import { Resource, databases } from 'harper';

/**
 * How far a base copy into this node has got: the key of the reload marker that ends it for PositionFeed, and the
 * catalog rows it holds until it settles, which would let it run again after a restart.
 */
export class CopyState extends Resource {
	static loadAsInstance = false;
	get() {
		const { tableId, auditStore, dbisDB } = databases.data.PositionFeed;
		let markerKey = null;
		for (const entry of auditStore.getRange({ start: 1 }))
			if (entry.type === 'reload' && entry.tableId === tableId) markerKey = entry.txnLogKey;
		const unsettled = [];
		for (const name of ['copyBound', 'copyCursor']) {
			const prefix = Symbol.for(name);
			for (const { key } of dbisDB.getRange({ start: prefix, end: [prefix, Buffer.from([0xff])] }))
				if (name === 'copyCursor' || key[2] === 'reserved') unsettled.push([name, ...key.slice(1)]);
		}
		return { markerKey, unsettled };
	}
}
