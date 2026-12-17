const assert = require('node:assert');
const { setupTestDBPath } = require('../testUtils');
const { table } = require('#src/resources/databases');
const { getIdOfRemoteNode } = require('#src/resources/nodeIdMapping');
const { requesterHoldsOwnWrites, originsHeldWhole } = require('#src/resources/subscriptionCheckpoint');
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

	it('holds a requester to the generation recorded for it, or with none recorded to holding none of its writes', async () => {
		const T = table({
			table: 'Generations',
			database: 'origins_held_whole',
			audit: true,
			attributes: [{ name: 'id', isPrimaryKey: true }],
		});
		const dbis = T.auditStore.rootStore.dbisDb;
		const id = getIdOfRemoteNode('routed', T.auditStore);
		await dbis.put([SEQ, id], { seqId: 2_000, nodes: [{ id, originLogKey: 2_000, originGeneration: 'g1' }] });
		// with no generation recorded, only holding none of its writes proves it lost none
		const copiedId = getIdOfRemoteNode('copied-only', T.auditStore);
		await dbis.put([COPY_BOUND, copiedId], { [copiedId]: 900 });
		getIdOfRemoteNode('named-only', T.auditStore);
		getIdOfRemoteNode('logged', T.auditStore);
		const rootStore = T.auditStore.rootStore;
		await rootStore.transaction(async (transaction) => {
			rootStore.useLog('logged').addEntry(Buffer.alloc(16, 1), transaction.id);
			rootStore.putSync('logged-entry', 1, { transaction });
		});
		rootStore.useLog('opened-only');
		getIdOfRemoteNode('opened-only', T.auditStore);
		assert.strictEqual(requesterHoldsOwnWrites(T.auditStore, dbis, 'routed', 'g1'), true);
		assert.strictEqual(requesterHoldsOwnWrites(T.auditStore, dbis, 'routed', 'g2'), false);
		assert.strictEqual(requesterHoldsOwnWrites(T.auditStore, dbis, 'routed', undefined), false);
		assert.strictEqual(requesterHoldsOwnWrites(T.auditStore, dbis, 'copied-only', 'g9'), false);
		assert.strictEqual(requesterHoldsOwnWrites(T.auditStore, dbis, 'logged', 'g9'), false);
		assert.strictEqual(requesterHoldsOwnWrites(T.auditStore, dbis, 'opened-only', 'g9'), true);
		assert.strictEqual(requesterHoldsOwnWrites(T.auditStore, dbis, 'named-only', 'g9'), true);
		assert.strictEqual(requesterHoldsOwnWrites(T.auditStore, dbis, 'unknown', 'g9'), true);
		// an unaudited table keeps received writes no log records, so holding none of them is unproven
		assert.strictEqual(requesterHoldsOwnWrites(T.auditStore, dbis, 'named-only', 'g9', undefined, false), false);
		assert.strictEqual(requesterHoldsOwnWrites(T.auditStore, dbis, 'routed', 'g1', undefined, false), true);
		assert.strictEqual(requesterHoldsOwnWrites(T.auditStore, dbis, 'unknown', 'g9', undefined, false), true);
	});

	it('holds the source of a snapshot join to the generation that wrote the log it handed over', async () => {
		const T = table({
			table: 'SourceGeneration',
			database: 'origins_held_whole',
			audit: true,
			attributes: [{ name: 'id', isPrimaryKey: true }],
		});
		const dbis = T.auditStore.rootStore.dbisDb;
		getIdOfRemoteNode('source', T.auditStore);
		const joined = { source: 'source', sourceGeneration: 's1' };
		assert.strictEqual(requesterHoldsOwnWrites(T.auditStore, dbis, 'source', 's1', joined), true);
		assert.strictEqual(requesterHoldsOwnWrites(T.auditStore, dbis, 'source', 's2', joined), false);
		assert.strictEqual(requesterHoldsOwnWrites(T.auditStore, dbis, 'other', 's2', joined), true);
		// a join record from before the generation was recorded names none
		assert.strictEqual(requesterHoldsOwnWrites(T.auditStore, dbis, 'source', 's2', { source: 'source' }), true);
	});

	it('holds no requester whole that a route saw under more than one generation, since it may have lost the older writes', async () => {
		const T = table({
			table: 'LeftGenerations',
			database: 'origins_held_whole',
			audit: true,
			attributes: [{ name: 'id', isPrimaryKey: true }],
		});
		const dbis = T.auditStore.rootStore.dbisDb;
		// its direct route saw it start over, as a recreated or restored database does
		const recreated = getIdOfRemoteNode('recreated', T.auditStore);
		await dbis.put([SEQ, recreated], {
			seqId: 2_000,
			nodes: [{ id: recreated, originLogKey: 2_000, originGeneration: 'g2', replacedGenerations: ['g1'] }],
		});
		// a relay carries the new generation while the direct route still names the old one
		const relayed = getIdOfRemoteNode('relayed', T.auditStore);
		const relay = getIdOfRemoteNode('relay', T.auditStore);
		await dbis.put([SEQ, relayed], {
			seqId: 2_000,
			nodes: [{ id: relayed, originLogKey: 2_000, originGeneration: 'g1' }],
		});
		await dbis.put([SEQ, relay], {
			seqId: 2_000,
			nodes: [
				{ id: relay, originLogKey: 2_000, originGeneration: 'r1' },
				{ id: relayed, originLogKey: 2_100, originGeneration: 'g2' },
			],
		});
		assert.strictEqual(requesterHoldsOwnWrites(T.auditStore, dbis, 'recreated', 'g2'), false);
		assert.strictEqual(requesterHoldsOwnWrites(T.auditStore, dbis, 'relayed', 'g2'), false);
		assert.strictEqual(requesterHoldsOwnWrites(T.auditStore, dbis, 'relay', 'r1'), true);
	});
});
