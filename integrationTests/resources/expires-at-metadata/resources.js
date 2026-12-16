// What the primary store holds, read without the table's read path, which hides (or evicts) an expired record.
export class RawEntry extends Resource {
	static loadAsInstance = false;
	async get(query) {
		const table = query?.get ? query.get('table') : query?.table;
		const id = query?.get ? query.get('id') : query?.id;
		const entry = databases.expiresatmeta[table].primaryStore.getEntry(id);
		return { present: entry?.value != null, expiresAt: entry?.expiresAt ?? null };
	}
}
