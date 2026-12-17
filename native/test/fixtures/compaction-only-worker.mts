import { recordHeader } from '../../lib/compaction.ts';
import { once } from 'node:events';
import { isMainThread, parentPort, Worker, workerData } from 'node:worker_threads';

// Runs in its own process, in which only the worker loads harper.node: the runtime unloads the addon
// when that worker ends, so anything the addon left for the event loop to call would crash the process.
if (isMainThread) {
	const mode = process.argv[2];
	const worker = new Worker(new URL(import.meta.url), { workerData: mode });
	await once(worker, 'message', { signal: AbortSignal.timeout(10_000) });
	const exited = once(worker, 'exit', { signal: AbortSignal.timeout(10_000) });
	if (mode === 'terminate') {
		await worker.terminate();
	} else {
		worker.postMessage('exit');
	}
	await exited;
	console.log('survived');
	process.exit(0);
} else {
	recordHeader();
	parentPort!.postMessage('loaded');
	parentPort!.on('message', () => (workerData === 'exit' ? process.exit(0) : parentPort!.close()));
}
