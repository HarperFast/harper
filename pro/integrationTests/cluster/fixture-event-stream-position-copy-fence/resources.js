import { Resource, databases } from 'harper';

const COPY_BOUND = Symbol.for('copyBound');

/** The keys of this node's copy-bound rows in `data`, without their leading symbol: `[peerId, 'reserved', pass]` while a copy pass is unsettled. */
export class CopyBounds extends Resource {
	static loadAsInstance = false;
	get() {
		const keys = [];
		for (const { key } of databases.data.Feed.dbisDB.getRange({
			start: COPY_BOUND,
			end: [COPY_BOUND, Buffer.from([0xff])],
		}))
			keys.push(key.slice(1));
		return keys;
	}
}

/** Removes QuietFeed's history and deletion tombstones on this node, as the retention cleanup does. */
export class PurgeQuietFeed extends Resource {
	static loadAsInstance = false;
	async post() {
		const table = databases.data.QuietFeed;
		await table.deleteHistory(Date.now() + 1, true);
		return { tombstoneRemains: Boolean(table.primaryStore.getEntry('q')) };
	}
}
