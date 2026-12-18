const { Origin, Mirror } = tables;

Mirror.sourcedFrom(Origin);

/** What each table has stored, read without a GET that would fill a missing Mirror row from Origin. */
export class StoredRows extends Resource {
	static loadAsInstance = false;

	allowRead(user) {
		return Boolean(user?.role?.permission?.super_user);
	}

	get() {
		const stored = (table) => {
			const rows = {};
			for (const { key, value, version } of table.primaryStore.getRange({ versions: true, snapshot: false }))
				rows[key] = value ? { name: value.name, version } : null;
			return rows;
		};
		return { origin: stored(Origin), mirror: stored(Mirror) };
	}
}
