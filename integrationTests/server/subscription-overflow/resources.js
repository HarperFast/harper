import { Resource, tables, transaction } from 'harper';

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

export class FeedStream extends Resource {
	static loadAsInstance = false;
	get() {
		return tables.Feed.subscribe({ omitCurrent: true });
	}
}

export class HeapProbe extends Resource {
	static loadAsInstance = false;
	get() {
		const collect = globalThis.gc;
		if (typeof collect === 'function') for (let i = 0; i < 4; i++) collect();
		return { heapUsed: process.memoryUsage().heapUsed, collected: typeof collect === 'function' };
	}
}
