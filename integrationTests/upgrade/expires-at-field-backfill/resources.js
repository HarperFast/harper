// Loads under both harper@5.1.22 and the current build.
const sessions = () => databases.expiresatlegacy.Session;

// What the primary store holds, read without the table's read path, which hides (or evicts) an expired record.
export class RawEntry extends Resource {
	static loadAsInstance = false;
	async get(query) {
		const id = query?.get ? query.get('id') : query?.id;
		const entry = sessions().primaryStore.getEntry(id);
		return { present: entry?.value != null, expiresAt: entry?.expiresAt ?? null };
	}
}

export class Maintenance extends Resource {
	static loadAsInstance = false;
	async post(query, body) {
		switch (body?.action) {
			case 'putWithNoExpiry':
				await sessions().put(body.record.id, body.record, { expiresAt: -1 });
				return { ok: true };
			case 'scanEvery':
				sessions().setTTLExpiration({ scanInterval: body.seconds });
				return { ok: true };
		}
		throw new Error(`unknown action ${body?.action}`);
	}
}
