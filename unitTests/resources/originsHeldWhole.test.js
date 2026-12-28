const assert = require('node:assert');
const { setupTestDBPath } = require('../testUtils');
const { table } = require('#src/resources/databases');
const { getIdOfRemoteNode } = require('#src/resources/nodeIdMapping');
const {
	requesterHoldsOwnWrites,
	originsHeldWhole,
	clearWholeByCopyMarks,
} = require('#src/resources/subscriptionCheckpoint');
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
		assert.deepStrictEqual(originsHeldWhole(T.auditStore, dbis), { whole: [1_000, 'g'] });
	});

	it('include an origin whose direct route began with every row it had of itself and has stayed whole since', async () => {
		const T = table({
			table: 'WholeByCopy',
			database: 'origins_held_whole_by_copy',
			audit: true,
			attributes: [{ name: 'id', isPrimaryKey: true }],
		});
		const dbis = T.auditStore.rootStore.dbisDb;
		// floor-only from after a copy, so no first-entry history: only the mark can make it whole
		const directRow = (name, extra) => {
			const id = getIdOfRemoteNode(name, T.auditStore);
			const node = {
				id,
				originLogKey: 2_000,
				closedFloor: 1_000,
				originGeneration: 'g',
				fullCoverage: true,
				wholeByCopy: ['g', 2_000],
				...extra,
			};
			return dbis.put([SEQ, id], { seqId: 2_000, nodes: [node] });
		};
		await directRow('copied');
		// the copy's own rows sit below its route's start; a whole state does not need that history
		await directRow('copy-bounded', { certifiedFrom: 1_500 });
		await dbis.put([COPY_BOUND, getIdOfRemoteNode('copy-bounded', T.auditStore)], {
			[getIdOfRemoteNode('copy-bounded', T.auditStore)]: 1_900,
		});
		await directRow('other-generation', { wholeByCopy: ['g0', 2_000] });
		// a build that does not keep the mark moved the row after it was written
		await directRow('row-moved', { wholeByCopy: ['g', 1_999] });
		await directRow('bare-generation', { wholeByCopy: 'g' });
		await directRow('no-floor-yet', { closedFloor: undefined, originGeneration: undefined });
		await directRow('partial', { partialHistory: true });
		await directRow('some-tables', { fullCoverage: false });
		await directRow('holed', { hole: true });
		await directRow('revoked', { floorRevoked: true });
		// a relay's entry for an origin is not the origin's own copy, whatever it says
		const relayed = getIdOfRemoteNode('relayed', T.auditStore);
		const relay = getIdOfRemoteNode('relay-of-copy', T.auditStore);
		await dbis.put([SEQ, relay], {
			seqId: 2_000,
			nodes: [
				{
					id: relayed,
					originLogKey: 2_000,
					closedFloor: 1_000,
					originGeneration: 'r',
					fullCoverage: true,
					wholeByCopy: ['r', 2_000],
				},
			],
		});
		// a hole any route of the generation saw voids it, even one the marked route did not see
		const elsewhere = getIdOfRemoteNode('holed-elsewhere', T.auditStore);
		const otherRoute = getIdOfRemoteNode('another-relay', T.auditStore);
		await directRow('holed-elsewhere');
		await dbis.put([SEQ, otherRoute], {
			seqId: 2_000,
			nodes: [{ id: elsewhere, originLogKey: 2_000, originGeneration: 'g', hole: true }],
		});
		assert.deepStrictEqual(originsHeldWhole(T.auditStore, dbis), {
			'copied': [1_000, 'g'],
			'copy-bounded': [1_000, 'g'],
		});
	});

	it('lose every copy mark when data last ran on a build without them, and keep the rest of the row', async () => {
		const T = table({
			table: 'Cleared',
			database: 'origins_held_whole_cleared',
			audit: true,
			attributes: [{ name: 'id', isPrimaryKey: true }],
		});
		const dbis = T.auditStore.rootStore.dbisDb;
		const marked = getIdOfRemoteNode('marked', T.auditStore);
		const plain = getIdOfRemoteNode('plain', T.auditStore);
		const node = { id: marked, originLogKey: 2_000, closedFloor: 1_000, originGeneration: 'g', fullCoverage: true };
		await dbis.put([SEQ, marked], { seqId: 2_000, nodes: [{ ...node, wholeByCopy: ['g', 2_000] }] });
		await dbis.put([SEQ, plain], { seqId: 2_000, nodes: [{ ...node, id: plain }] });
		assert.deepStrictEqual(originsHeldWhole(T.auditStore, dbis), { marked: [1_000, 'g'] });
		assert.strictEqual(clearWholeByCopyMarks(dbis), 1);
		assert.deepStrictEqual(JSON.parse(JSON.stringify(dbis.getSync([SEQ, marked]))), { seqId: 2_000, nodes: [node] });
		assert.deepStrictEqual(originsHeldWhole(T.auditStore, dbis), {});
		assert.strictEqual(clearWholeByCopyMarks(dbis), 0);
	});

	it('take the higher floor when a route holds an origin both by history and by its copy', async () => {
		const T = table({
			table: 'WholeBoth',
			database: 'origins_held_whole_both',
			audit: true,
			attributes: [{ name: 'id', isPrimaryKey: true }],
		});
		const dbis = T.auditStore.rootStore.dbisDb;
		const origin = getIdOfRemoteNode('both', T.auditStore);
		const relay = getIdOfRemoteNode('both-relay', T.auditStore);
		await dbis.put([SEQ, origin], {
			seqId: 3_000,
			nodes: [
				{
					id: origin,
					originLogKey: 3_000,
					closedFloor: 2_000,
					originGeneration: 'b',
					fullCoverage: true,
					wholeByCopy: ['b', 3_000],
				},
			],
		});
		await dbis.put([SEQ, relay], {
			seqId: 3_000,
			nodes: [
				{
					id: origin,
					originLogKey: 3_000,
					closedFloor: 1_000,
					originGeneration: 'b',
					certifiedFrom: 0,
					fullCoverage: true,
				},
			],
		});
		assert.deepStrictEqual(originsHeldWhole(T.auditStore, dbis), { both: [2_000, 'b'] });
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
