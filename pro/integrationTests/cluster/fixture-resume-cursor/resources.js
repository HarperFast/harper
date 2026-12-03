// Read-only: the `data` rows a restarted subscription to `peer` reads to choose between resuming and copying.
export class ResumeCursor extends Resource {
	static loadAsInstance = false;

	get(target) {
		const table = Object.values(databases.data ?? {})[0];
		if (!table) return { tablePresent: false };
		const auditStore = table.auditStore;
		const logs = auditStore.loadLogs();
		const names = logs.map((log) => log?.name);
		const peerId = logs.indexOf(auditStore.logByName.get(target.get('peer')));
		if (!(peerId > 0)) return { tablePresent: true, peerKnown: false };
		const row = table.dbisDB.getSync([Symbol.for('seq'), peerId]);
		return {
			tablePresent: true,
			peerKnown: true,
			seqId: row?.seqId ?? null,
			copyCursor: table.dbisDB.getSync([Symbol.for('copyCursor'), peerId]) != null,
			nodes: Object.fromEntries(
				(row?.nodes ?? []).map((node) => [
					names[node.id] ?? node.id,
					{
						originLogKey: node.originLogKey ?? null,
						fullCoverage: node.fullCoverage ?? null,
						partialHistory: node.partialHistory ?? null,
					},
				])
			),
		};
	}
}
