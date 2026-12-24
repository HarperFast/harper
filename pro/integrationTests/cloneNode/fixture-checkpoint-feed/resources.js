export class RouteState extends Resource {
	static loadAsInstance = false;
	post(target, data) {
		const Table = databases.snap.Item;
		const auditStore = Table.auditStore;
		const nodeLogs = auditStore.loadLogs();
		const peerId = nodeLogs.indexOf(auditStore.logByName.get(data.peer));
		const row = Table.dbisDB.getSync([Symbol.for('seq'), peerId]);
		const node = row?.nodes?.find((entry) => entry.id === peerId);
		const join = auditStore.rootStore.getBinarySync(Symbol.for('snapshot-join'));
		return {
			seqId: row?.seqId ?? null,
			closedFloor: node?.closedFloor ?? null,
			originGeneration: node?.originGeneration ?? null,
			fullCoverage: node?.fullCoverage ?? null,
			certifiedFrom: node?.certifiedFrom ?? null,
			join: join ? Buffer.from(join).toString('base64') : null,
		};
	}
}
