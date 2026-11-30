export class Cursor extends Resource {
	static loadAsInstance = false;
	static async *connect(_target, _incomingMessages, request) {
		yield { event: 'cursor', data: { lastEventId: request.lastEventId ?? null }, id: 'cursor-1' };
	}
}

/** Stands in for a replication base copy: rows stored with no audit entry, then the table's reload marker. */
export class BaseCopy extends Resource {
	static async post(_target, data) {
		const { ids } = await data;
		const { ResumeFeed } = tables;
		for (const id of ids) await ResumeFeed.primaryStore.put(id, { id, value: id });
		await ResumeFeed.writeReloadMarker();
		return { copied: ids.length };
	}
}
