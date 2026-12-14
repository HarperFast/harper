const assert = require('node:assert');
const { setupTestDBPath } = require('../testUtils');
const { table } = require('#src/resources/databases');
const { getIdOfRemoteNode } = require('#src/resources/nodeIdMapping');
const { heldOriginGeneration, originsHeldWhole } = require('#src/resources/subscriptionCheckpoint');
const { setMainIsWorker } = require('#js/server/threads/manageThreads');

const isRocksDB = process.env.HARPER_STORAGE_ENGINE !== 'lmdb';
const SEQ = Symbol.for('seq');
const COPY_BOUND = Symbol.for('copyBound');

describe('The origins a node holds the whole history of', function () {
	if (!isRocksDB) return;
	before(() => {
		setupTestDBPath();
		setMainIsWorker(true);
	});

	it('are those a route certified from the first entry, with nothing copied in, partial or revoked', async () => {
		const T = table({
			table: 'Whole',
			database: 'origins_held_whole',
			audit: true,
			attributes: [{ name: 'id', isPrimaryKey: true }],
		});
		const dbis = T.auditStore.rootStore.dbisDb;
		const routeRow = (name, extra) => {
			const id = getIdOfRemoteNode(name, T.auditStore);
			const node = {
				id,
				originLogKey: 2_000,
				closedFloor: 1_000,
				originGeneration: 'g',
				certifiedFrom: 0,
				fullCoverage: true,
				...extra,
			};
			return dbis.put([SEQ, id], { seqId: 2_000, nodes: [node] });
		};
		await routeRow('whole');
		await routeRow('late', { certifiedFrom: 500 });
		await routeRow('partial', { partialHistory: true });
		await routeRow('some-tables', { fullCoverage: false });
		await routeRow('holed', { hole: true });
		await routeRow('revoked', { floorRevoked: true });
		await routeRow('copied');
		await dbis.put([COPY_BOUND, getIdOfRemoteNode('whole', T.auditStore)], {
			[getIdOfRemoteNode('copied', T.auditStore)]: 900,
		});
		assert.deepStrictEqual(originsHeldWhole(T.auditStore, dbis), { whole: 1_000 });
	});

	it('reports the generation recorded for an origin, and whether anything of it is held', async () => {
		const T = table({
			table: 'Generations',
			database: 'origins_held_whole',
			audit: true,
			attributes: [{ name: 'id', isPrimaryKey: true }],
		});
		const dbis = T.auditStore.rootStore.dbisDb;
		const id = getIdOfRemoteNode('routed', T.auditStore);
		await dbis.put([SEQ, id], { seqId: 2_000, nodes: [{ id, originLogKey: 2_000, originGeneration: 'g1' }] });
		const copiedId = getIdOfRemoteNode('copied-only', T.auditStore);
		await dbis.put([COPY_BOUND, copiedId], { [copiedId]: 900 });
		getIdOfRemoteNode('named-only', T.auditStore);
		assert.strictEqual(heldOriginGeneration(T.auditStore, dbis, 'routed', false), 'g1');
		assert.strictEqual(heldOriginGeneration(T.auditStore, dbis, 'copied-only', false), null);
		assert.strictEqual(heldOriginGeneration(T.auditStore, dbis, 'named-only', true), null);
		assert.strictEqual(heldOriginGeneration(T.auditStore, dbis, 'named-only', false), undefined);
	});
});
