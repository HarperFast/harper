// Test-only `threads.preload` module (harper#4923). Runs on every worker thread, replication-pool workers
// included, and is inert unless HARPER_TEST_WORKER_STALL=1. It models a worker whose event loop has stopped
// turning over — the fault the subscription relocation recovers from — without exiting the thread, and makes
// the stall self-release after a bounded time so the old owner resumes (emitting its late, retired reports)
// and teardown is clean, without the test having to reach the blocked worker over HTTP.
//
// A stall command arrives over a BroadcastChannel from the fixture-worker-stall StallWorker endpoint:
//   { type: 'stall', threadId, id }   the named thread blocks its event loop (Atomics.wait) until the timeout
//
// The stall is NOT resumed by an external command: on some platforms (macOS reusePort) an HTTP request cannot
// be reliably routed onto a responsive worker while a sibling is blocked, so a resume request could hang on
// the blocked worker forever. Instead the blocked thread wakes itself after SELF_RESUME_MS.
import { BroadcastChannel, isMainThread, threadId, workerData } from 'node:worker_threads';

const CHANNEL = 'harper-test-worker-stall';
const threadType = workerData?.name;
// Longer than the relocation window (silence 30s + two reconcile ticks + reconnect, ~45s) so the stall always
// outlasts the relocation it is meant to trigger, and short enough that teardown of a failed test does not
// wait long for the worker to come back. Keep in sync with stalledOwnerRelocation.test.mjs.
// HARPER_TEST_WORKER_STALL_MS overrides it for a test that needs the stall to outlast a worker recycle (120s).
const SELF_RESUME_MS = Number(process.env.HARPER_TEST_WORKER_STALL_MS) || 75_000;

if (process.env.HARPER_TEST_WORKER_STALL === '1' && !isMainThread) listenForStallCommands();

function listenForStallCommands() {
	const channel = new BroadcastChannel(CHANNEL);
	channel.unref();
	let stalling = false;
	channel.onmessage = ({ data: command }) => {
		if (!command || command.type !== 'stall' || command.threadId !== threadId) return;
		// A retried /StallWorker can deliver a second stall for this thread; arming it again would re-block
		// after the self-resume. Ack the duplicate so the caller settles, but only arm once.
		if (stalling) {
			channel.postMessage({ ack: command.id, threadId, threadType });
			return;
		}
		stalling = true;
		const view = new Int32Array(new SharedArrayBuffer(4));
		// Ack BEFORE the loop stops turning over so the caller sees the stall land. Deferred block (like
		// fixture-worker-exit's exit) lets the ack flush; the worker then self-resumes when Atomics.wait times
		// out after SELF_RESUME_MS.
		channel.postMessage({ ack: command.id, threadId, threadType });
		setTimeout(() => {
			Atomics.wait(view, 0, 0, SELF_RESUME_MS);
			stalling = false;
		}, 100).unref();
	};
}
