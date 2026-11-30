export class Cursor extends Resource {
	static loadAsInstance = false;
	static async *connect(_target, _incomingMessages, request) {
		yield { event: 'cursor', data: { lastEventId: request.lastEventId ?? null }, id: 'cursor-1' };
	}
}

export class BaseCopy extends Resource {
	static async post(_target, data) {
		const { ids, remove = [] } = await data;
		const { ResumeFeed } = tables;
		for (const id of ids) await ResumeFeed.primaryStore.put(id, { id, value: id });
		for (const id of remove) await ResumeFeed.primaryStore.remove(id);
		await ResumeFeed.writeReloadMarker();
		return { copied: ids.length };
	}
}
