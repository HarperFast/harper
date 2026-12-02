// Test-only `threads.preload` module (harper#4923). Runs on every worker thread, replication-pool workers
// included, and is inert unless HARPER_TEST_WORKER_STALL=1. It models a worker whose event loop has stopped
// turning over — the fault the subscription relocation recovers from — without exiting the thread, and makes
// the stall RELEASABLE so a test can resume the old owner and prove its late reports cannot disturb the
// replacement.
//
// Commands arrive over a BroadcastChannel from the fixture-worker-stall endpoints:
//   { type: 'stall', threadId, id }   the named thread blocks its event loop (Atomics.wait) until resumed
//   { type: 'resume', threadId, id }  releases that thread's stall, from a sibling that holds its control
// A stalling thread first broadcasts its shared control buffer as { type: 'stall-control', threadId } so a
// sibling — whose loop is NOT blocked — can wake it; the blocked thread cannot process its own resume.
import { BroadcastChannel, isMainThread, threadId, workerData } from 'node:worker_threads';

const CHANNEL = 'harper-test-worker-stall';
const threadType = workerData?.name;

if (process.env.HARPER_TEST_WORKER_STALL === '1' && !isMainThread) listenForStallCommands();

function listenForStallCommands() {
	const channel = new BroadcastChannel(CHANNEL);
	channel.unref();
	// threadId -> Int32Array over a sibling's shared stall control, so this thread can wake that one.
	const siblingControls = new Map();
	let stalling = false;
	channel.onmessage = ({ data: command }) => {
		if (!command) return;
		if (command.type === 'stall-control' && command.threadId !== threadId) {
			siblingControls.set(command.threadId, new Int32Array(command.control));
			return;
		}
		if (command.type === 'stall' && command.threadId === threadId) {
			// A retried /StallWorker can deliver a second stall for this thread; arming it again would re-block
			// after a resume. Ack the duplicate so the caller settles, but only arm once.
			if (stalling) {
				channel.postMessage({ ack: command.id, threadId, threadType });
				return;
			}
			stalling = true;
			const control = new SharedArrayBuffer(4);
			const view = new Int32Array(control);
			// Broadcast the control and ack BEFORE the loop stops turning over, so siblings can wake it and
			// the caller sees the stall land. Deferred block (like fixture-worker-exit's exit) lets both flush.
			channel.postMessage({ type: 'stall-control', threadId, control });
			channel.postMessage({ ack: command.id, threadId, threadType });
			setTimeout(() => Atomics.wait(view, 0, 0), 100).unref();
			return;
		}
		if (command.type === 'resume') {
			if (command.threadId === threadId) stalling = false;
			const view = siblingControls.get(command.threadId);
			if (!view) return;
			Atomics.store(view, 0, 1);
			Atomics.notify(view, 0);
			siblingControls.delete(command.threadId);
			channel.postMessage({ ack: command.id, threadId, threadType, resumed: command.threadId });
		}
	};
}
