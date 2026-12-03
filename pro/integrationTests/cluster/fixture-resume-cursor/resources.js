const field = (record, name) => (record instanceof Map ? record.get(name) : record?.[name]);
const entriesOf = (value) => (value instanceof Map ? [...value] : Object.entries(value ?? {}));

export class ResumeCursor extends Resource {
	static loadAsInstance = false;

	get(target) {
		if (!this.getCurrentUser()?.role?.permission?.super_user) {
			throw Object.assign(new Error('ResumeCursor requires a super user'), { statusCode: 403 });
		}
		const table = databases.data?.[target.get('table')];
		if (!table) return { tablePresent: false };
		// an origin whose rows arrived only by copy has a node id but no transaction log on this node
		const stored = table.auditStore.getBinary(Symbol.for('remote-ids'));
		const mapping = stored && table.dbisDB.encoder.decode(stored);
		const nameToId = new Map(entriesOf(field(mapping, 'remoteNameToId')));
		const names = new Map([...nameToId].map(([name, id]) => [id, name]));
		const peerId = nameToId.get(target.get('peer'));
		if (!(peerId > 0)) return { tablePresent: true, peerKnown: false };
		const row = table.dbisDB.getSync([Symbol.for('seq'), peerId]);
		return {
			tablePresent: true,
			peerKnown: true,
			seqId: row?.seqId ?? null,
			copyCursor: table.dbisDB.getSync([Symbol.for('copyCursor'), peerId]) != null,
			nodes: Object.fromEntries(
				(row?.nodes ?? []).map((node) => [
					names.get(node.id) ?? node.id,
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
