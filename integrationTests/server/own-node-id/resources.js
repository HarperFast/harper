// Nothing in core sets a non-zero own node id yet, so this fixture stores one on a fresh database before its first
// write, as the step that will set it does, and reports what the instance then uses.
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { Resource, databases, server } from 'harper';

const nativeRequire = createRequire(import.meta.url);
const core = process.env.OWN_NODE_ID_FIXTURE_CORE;
const { pack, unpack } = nativeRequire(join(core, '../node_modules/msgpackr'));
const { getThisNodeId, exportIdMapping, invalidateNodeNames } = nativeRequire(join(core, 'resources/nodeIdMapping.js'));
const { commitAuditMetadata } = nativeRequire(join(core, 'resources/auditStore.js'));

const { OwnNodeIdRecord } = databases.ownnodeid;
const MAPPING = Symbol.for('remote-ids');
commitAuditMetadata(
	OwnNodeIdRecord.auditStore,
	(read) => {
		const stored = read(MAPPING);
		if (stored && unpack(stored).ownNodeId !== undefined) return;
		return [[MAPPING, pack({ remoteNameToId: { 'fixture-source': 0 }, ownNodeId: Number(process.env.OWN_NODE_ID) })]];
	},
	'node id mapping'
);
invalidateNodeNames(OwnNodeIdRecord.auditStore);

export class OwnNodeIdProbe extends Resource {
	static loadAsInstance = false;
	get(target) {
		const id = String(target.id ?? target);
		const auditStore = OwnNodeIdRecord.auditStore;
		return {
			thisNodeId: getThisNodeId(auditStore),
			hostname: server.hostname,
			mapping: exportIdMapping(auditStore),
			rowNodeId: OwnNodeIdRecord.primaryStore.getEntry(id)?.nodeId,
			localEntries: [...auditStore.getRange({ start: 1, log: 'local' })]
				.filter((entry) => entry.recordId === id)
				.map((entry) => ({ type: entry.type, nodeId: entry.nodeId })),
		};
	}
}
