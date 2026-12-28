// Test-only component for harper#4923. Its endpoint runs on an HTTP worker and relays a stall command to
// workerStallInjector.mjs, preloaded on every worker thread. Blocking a worker's event loop is the fault that
// subscription relocation recovers from, and no operation produces it on demand within a bounded time. The
// stall self-releases after a timeout (see the injector), so there is no resume endpoint.
//
// Inert unless the node was started with HARPER_TEST_WORKER_STALL=1 and the injector preloaded.
import { BroadcastChannel } from 'node:worker_threads';

const CHANNEL = 'harper-test-worker-stall';

// Resolves with the acks that arrive within `windowMs`, or as soon as thread `untilThreadId` acks.
function sendStallCommand(command, untilThreadId, windowMs = 5000) {
	const id = `${Date.now()}-${Math.random()}`;
	const channel = new BroadcastChannel(CHANNEL);
	const acks = [];
	return new Promise((resolve) => {
		const finish = () => {
			clearTimeout(timer);
			channel.close();
			resolve(acks);
		};
		const timer = setTimeout(finish, windowMs);
		channel.onmessage = ({ data }) => {
			if (data?.ack !== id) return;
			acks.push({ threadId: data.threadId, threadType: data.threadType });
			if (data.threadId === untilThreadId) finish();
		};
		channel.postMessage({ ...command, id });
	});
}

// GET /StallWorker/<threadId>: the named worker thread blocks its event loop until the injector self-resumes
// it. The response may be lost if the stalled thread is the one serving it; the test confirms the stall by its
// observable effect (the subscription relocating off it).
export class StallWorker extends Resource {
	static loadAsInstance = false;

	async get(target) {
		target.checkPermission = false;
		const threadId = Number(target.id);
		const [stalled] = await sendStallCommand({ type: 'stall', threadId }, threadId);
		return { stalled: stalled?.threadId ?? null };
	}
}
