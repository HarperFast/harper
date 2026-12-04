// Drives subscription-overflow.test.ts: Flood publishes to Feed from the worker, HeapProbe reports that worker's heap.
import { Resource, tables, transaction } from 'harper';

/** POST { from, count, size, batch }: publishes messages `from` to `from + count - 1`, `batch` per transaction. */
export class Flood extends Resource {
	static loadAsInstance = false;
	async post(_target, data) {
		const { from, count, size = 0, batch = 50 } = await data;
		const filler = 'x'.repeat(size);
		for (let start = from; start < from + count; start += batch) {
			const end = Math.min(start + batch, from + count);
			await transaction({}, async (context) => {
				for (let seq = start; seq < end; seq++) tables.Feed.publish(`m${seq}`, { seq, filler }, context);
			});
		}
		return { published: count };
	}
}

/** GET: the heap of the worker serving the subscriptions, after forced collections when gc is exposed. */
export class HeapProbe extends Resource {
	static loadAsInstance = false;
	get() {
		const collect = globalThis.gc;
		if (typeof collect === 'function') for (let i = 0; i < 4; i++) collect();
		return { heapUsed: process.memoryUsage().heapUsed, collected: typeof collect === 'function' };
	}
}
