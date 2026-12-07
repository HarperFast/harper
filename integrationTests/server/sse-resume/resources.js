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

const broadcastWrites = [];
let sibling;

// Commits the write a request names in x-write-during-authorization while the request is being authorized, and
// returns once a collection subscriber has received it, so the broadcast has passed it before the stream registers.
export class GatedFeed extends tables.ResumeFeed {
	async allowRead(user, target, context) {
		const value = this.getContext()?.headers?.get?.('x-write-during-authorization');
		if (value) {
			const { ResumeFeed } = tables;
			const id = this.getId();
			sibling ??= await ResumeFeed.subscribe(
				{ isCollection: true, omitCurrent: true, listener: (event) => broadcastWrites.push(event) },
				{}
			);
			const seen = broadcastWrites.length;
			// contexts of their own, so the write commits instead of joining this request's transaction
			if (value === 'delete') await ResumeFeed.delete(id, {});
			else await ResumeFeed.put(id, { id, value }, {});
			const deadline = Date.now() + 10_000;
			while (!broadcastWrites.slice(seen).some((event) => event.id === id)) {
				if (Date.now() > deadline) throw new Error(`The write to ${id} during authorization was never broadcast`);
				await new Promise((resolve) => setTimeout(resolve, 10));
			}
		}
		return super.allowRead(user, target, context);
	}
}
