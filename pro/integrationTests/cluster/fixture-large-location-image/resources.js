// Test-only component: serves a LargeLocation record's referenced blob bytes, so copyGapCursorBanking can
// check each record against its deterministic payload.
export class LargeLocationImage extends Resource {
	async get(target) {
		target.checkPermission = false;
		const record = await databases.data.LargeLocation.get(Number(target.id));
		if (!record?.image) return new Response(null, { status: 404 });
		return new Response(record.image, { headers: { 'Content-Type': 'application/octet-stream' } });
	}
}

// Origins this node's route from `peer` records as holed, from the route's `[seq, peer]` row.
export class RouteHoles extends Resource {
	static loadAsInstance = false;
	get(target) {
		const Table = databases.data.LargeLocation;
		const nodeLogs = Table.auditStore.loadLogs();
		const nameById = new Map([...Table.auditStore.logByName].map(([name, log]) => [nodeLogs.indexOf(log), name]));
		const peerId = nodeLogs.indexOf(Table.auditStore.logByName.get(target.get('peer')));
		const row = peerId >= 0 ? Table.dbisDB.getSync([Symbol.for('seq'), peerId]) : undefined;
		// a route row that was never found must not read as "no holes"
		if (!Array.isArray(row?.nodes)) {
			const error = new Error(`no [seq] route row for peer ${target.get('peer')} (log id ${peerId})`);
			error.statusCode = 404;
			throw error;
		}
		return row.nodes.filter((node) => node.hole).map((node) => nameById.get(node.id) ?? node.id);
	}
}

/** The entry type of every record entry in this node's logs, to assert what replication delivered. */
export class LocationLogTypes extends Resource {
	static loadAsInstance = false;
	get() {
		const entries = [];
		for (const entry of tables.LargeLocation.auditStore.getRange({ start: 0, snapshot: false }))
			if (entry.recordId !== undefined) entries.push([entry.recordId, entry.type]);
		return entries;
	}
}
