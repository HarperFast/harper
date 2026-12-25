const assert = require('node:assert');
const { mkdirSync, readdirSync, rmSync, utimesSync } = require('node:fs');
const { join } = require('node:path');
const { pack, unpack } = require('msgpackr');
const { setupTestDBPath } = require('../testUtils.js');
const { table, closeDatabase, openRocksDatabase, resolveDatabasePath } = require('#src/resources/databases');
const { setMainIsWorker } = require('#src/server/threads/manageThreads');
const { transaction } = require('#src/resources/transaction');
const env = require('#src/utility/environment/environmentManager');
const { CONFIG_PARAMS } = require('#src/utility/hdbTerms');
const { clearThisNodeName } = require('#src/server/nodeName');
const { getThisNodeId, exportIdMapping, getIdOfRemoteNode } = require('#src/resources/nodeIdMapping');
const {
	commitAuditMetadata,
	getDatabaseGeneration,
	awaitOwnLogProof,
	ownLogProvenWhole,
	persistOriginClosedFloor,
	proveOwnLogWhole,
	readLocalIssuanceCeiling,
	readOriginClosedFloor,
	readSnapshotJoin,
	stampDatabaseDirectory,
	stampSnapshotJoin,
	SnapshotJoinRefused,
} = require('#src/resources/auditStore');
const { certifyOriginFloor } = require('#src/resources/originClosedFloor');
const {
	positionBefore,
	captureCertifiedFloors,
	receivedCopiesMark,
	writeCopyBounds,
} = require('#src/resources/subscriptionCheckpoint');

const isRocksDB = process.env.HARPER_STORAGE_ENGINE !== 'lmdb';
const SOURCE = 'join-source';
const PEER = 'join-peer';
const JOINER = 'join-clone';
const SEQ = Symbol.for('seq');
const PURGE_BOUNDS = Symbol.for('log-purge-bounds');
const NODE_LOCAL = Symbol.for('joinTestNodeLocal');

describe('Joining a cluster from a copy of another node’s database', function () {
	if (!isRocksDB) return;
	this.timeout(30_000);
	const previousHostname = env.get(CONFIG_PARAMS.NODE_HOSTNAME);
	let sequence = 0;
	let logKey = Date.now() - 3_600_000;
	const nextLogKey = () => (logKey += 10_000);

	before(() => {
		setupTestDBPath();
		setMainIsWorker(true);
	});
	after(() => {
		env.setProperty(CONFIG_PARAMS.NODE_HOSTNAME, previousHostname);
		clearThisNodeName();
	});
	// a joined copy fails every catalogue scan made under another node name
	const created = [];
	afterEach(async () => {
		for (const name of created.splice(0)) {
			await closeDatabase(name, { requireClosed: true }).catch(() => {});
			rmSync(resolveDatabasePath(name), { recursive: true, force: true });
		}
	});
	function useNodeName(name) {
		env.setProperty(CONFIG_PARAMS.NODE_HOSTNAME, name);
		clearThisNodeName();
	}
	function openTable(name) {
		return table({
			database: name,
			table: 'Node',
			audit: true,
			attributes: [{ name: 'id', isPrimaryKey: true }, { name: 'value' }],
		});
	}
	function applyFromOrigin(Node, id, record, nodeId, version) {
		const context = { source: {}, sourceApply: true, timestamp: version };
		return transaction(context, async () => {
			const resource = await Node.getResource(id, context);
			return resource._writeUpdate(id, record, true, { isNotification: true, nodeId, version });
		});
	}
	const entriesIn = (Node, log) => [...Node.auditStore.getRange({ start: 1, log })];
	const logsAt = (path) =>
		readdirSync(join(path, 'transaction_logs'))
			.filter((name) => !name.startsWith('.'))
			.sort();
	const logNames = (name) => logsAt(resolveDatabasePath(name));

	async function sourceCopy({ floor = true, prepare, ownWrite = true } = {}) {
		useNodeName(SOURCE);
		const name = `snapjoin${++sequence}`;
		created.push(name);
		const Node = openTable(name);
		if (ownWrite) await Node.put('own', { id: 'own', value: 'from-source' });
		const peerId = getIdOfRemoteNode(PEER, Node.auditStore);
		const peerVersion = nextLogKey();
		await applyFromOrigin(Node, 'relayed', { id: 'relayed', value: 'from-peer' }, peerId, peerVersion);
		const dbis = Node.dbisDB ?? Node.auditStore.rootStore.dbisDb;
		await dbis.put([SEQ, peerId], {
			seqId: peerVersion,
			nodes: [
				{ id: peerId, originLogKey: peerVersion, closedFloor: peerVersion, originGeneration: 'g', certifiedFrom: 0 },
				{ id: 0, originLogKey: peerVersion, lastTxnTime: Date.now() + 60_000 },
			],
		});
		await dbis.put(NODE_LOCAL, { of: SOURCE });
		await dbis.put([NODE_LOCAL, PEER], { of: SOURCE });
		let certified;
		if (floor) {
			const rootStore = Node.auditStore.rootStore;
			certified = certifyOriginFloor(rootStore);
			for (let retry = 0; certified === null && retry < 100; retry++) certified = certifyOriginFloor(rootStore);
			assert.ok(certified > 0, 'precondition: the source certified a floor');
			persistOriginClosedFloor(Node.auditStore, certified);
		}
		await prepare?.(Node, dbis);
		const generation = getDatabaseGeneration(Node.auditStore).id;
		assert.strictEqual(await closeDatabase(name, { requireClosed: true }), true);
		return { name, path: resolveDatabasePath(name), peerId, peerVersion, floor: certified, generation };
	}
	const identity = (extra) => ({
		sourceName: SOURCE,
		nodeName: JOINER,
		nodeLocalKeys: ['joinTestNodeLocal'],
		...extra,
	});
	async function refused(copy, options, pattern, retryable = false) {
		const before = logsAt(copy.path);
		await assert.rejects(stampSnapshotJoin(copy.path, identity(options)), (error) => {
			assert.ok(error instanceof SnapshotJoinRefused, String(error));
			assert.match(error.message, pattern);
			assert.strictEqual(error.retryable, retryable);
			return true;
		});
		assert.deepStrictEqual(logsAt(copy.path), before);
		useNodeName(SOURCE);
		const Node = openTable(copy.name);
		assert.strictEqual(getThisNodeId(Node.auditStore), 0);
		assert.strictEqual(readSnapshotJoin(Node.auditStore), undefined);
		assert.strictEqual((await Node.get('own')).value, 'from-source');
	}

	it('gives the joining node its own id and log, and keeps every row and entry the source’s', async () => {
		const copy = await sourceCopy();
		const joined = await stampSnapshotJoin(copy.path, identity());
		assert.deepStrictEqual(joined, {
			source: SOURCE,
			node: JOINER,
			sourceId: 0,
			ownNodeId: copy.peerId + 1,
			floor: copy.floor,
			sourceGeneration: copy.generation,
			sourceCopies: '-',
		});
		assert.deepStrictEqual(logNames(copy.name), [PEER, SOURCE]);
		await stampDatabaseDirectory(copy.path, { carriesLog: true });

		useNodeName(JOINER);
		const Node = openTable(copy.name);
		const { auditStore } = Node;
		assert.strictEqual(getThisNodeId(auditStore), joined.ownNodeId);
		assert.deepStrictEqual(exportIdMapping(auditStore), {
			[SOURCE]: 0,
			[PEER]: copy.peerId,
			[JOINER]: joined.ownNodeId,
		});
		assert.notStrictEqual(getDatabaseGeneration(auditStore).id, copy.generation);
		assert.strictEqual(readOriginClosedFloor(auditStore), 0);

		assert.strictEqual((await Node.get('own')).value, 'from-source');
		assert.strictEqual((await Node.get('relayed')).value, 'from-peer');
		const sourceEntries = entriesIn(Node, SOURCE).filter((entry) => entry.recordId === 'own');
		assert.strictEqual(sourceEntries.length, 1);
		assert.strictEqual(sourceEntries[0].nodeId ?? 0, 0);
		assert.strictEqual(entriesIn(Node, 'local').length, 0);

		await Node.put('mine', { id: 'mine', value: 'from-clone' });
		const mine = entriesIn(Node, 'local');
		assert.strictEqual(mine.length, 1);
		assert.strictEqual(mine[0].nodeId, joined.ownNodeId);
		assert.strictEqual(entriesIn(Node, SOURCE).length, sourceEntries.length);
		const history = [];
		for await (const entry of await Node.getHistoryOfRecord('own')) history.push(entry);
		assert.strictEqual(history.length, 1);
		assert.strictEqual(history[0].value?.value, 'from-source');
	});

	it('keeps the id the source minted for a node its cluster named before it joined', async () => {
		let joinerId;
		const copy = await sourceCopy({
			prepare: async (Node) => {
				joinerId = getIdOfRemoteNode(JOINER, Node.auditStore);
				// the source opens a log for a named peer before anything arrives from it
				Node.auditStore.rootStore.useLog(JOINER);
				await commitAuditMetadata(
					Node.auditStore,
					() => [
						[
							PURGE_BOUNDS,
							pack({
								epoch: 0,
								trackedFrom: 0,
								cutoff: 0,
								observedAt: 5,
								logs: { local: [7, 5, 9], [JOINER]: [3, 5, 4] },
								positions: {},
							}),
						],
					],
					'test purge bounds'
				);
			},
		});
		assert.deepStrictEqual(readdirSync(join(copy.path, 'transaction_logs', JOINER)), ['txn.purged']);

		const joined = await stampSnapshotJoin(copy.path, identity());
		assert.strictEqual(joined.ownNodeId, joinerId);
		assert.deepStrictEqual(logNames(copy.name), [PEER, SOURCE, 'local']);
		const root = openRocksDatabase(copy.path, { disableWAL: false });
		try {
			const { logs } = unpack(root.getBinarySync(PURGE_BOUNDS));
			assert.deepStrictEqual(logs, { [SOURCE]: [7, 5, 9], local: [3, 5, 4] });
		} finally {
			root.close();
		}
		await stampDatabaseDirectory(copy.path, { carriesLog: true });

		useNodeName(JOINER);
		const Node = openTable(copy.name);
		assert.strictEqual(getThisNodeId(Node.auditStore), joinerId);
		assert.deepStrictEqual(exportIdMapping(Node.auditStore), { [SOURCE]: 0, [PEER]: copy.peerId, [JOINER]: joinerId });
		await Node.put('mine', { id: 'mine', value: 'from-clone' });
		const mine = entriesIn(Node, 'local');
		assert.strictEqual(mine.length, 1);
		assert.strictEqual(mine[0].nodeId, joinerId);
	});

	it('joins a copy with no log of the source’s own, which a backup leaves out when the source never wrote', async () => {
		let joinerId;
		const copy = await sourceCopy({
			ownWrite: false,
			prepare: async (Node) => {
				joinerId = getIdOfRemoteNode(JOINER, Node.auditStore);
				Node.auditStore.rootStore.useLog(JOINER);
			},
		});
		rmSync(join(copy.path, 'transaction_logs', 'local'), { recursive: true, force: true });
		const joined = await stampSnapshotJoin(copy.path, identity());
		assert.strictEqual(joined.emptySourceLog, true);
		assert.strictEqual(joined.ownNodeId, joinerId);
		assert.deepStrictEqual(logNames(copy.name), [PEER, 'local']);
		// run again, as after a crash: the log adopted for this node stays its own
		assert.deepStrictEqual(await stampSnapshotJoin(copy.path, identity()), joined);
		assert.deepStrictEqual(logNames(copy.name), [PEER, 'local']);
		await stampDatabaseDirectory(copy.path, { carriesLog: true });

		useNodeName(JOINER);
		const Node = openTable(copy.name);
		assert.strictEqual(getThisNodeId(Node.auditStore), joinerId);
		assert.strictEqual((await Node.get('relayed')).value, 'from-peer');
		await Node.put('mine', { id: 'mine', value: 'from-clone' });
		const mine = entriesIn(Node, 'local');
		assert.strictEqual(mine.length, 1);
		assert.strictEqual(mine[0].nodeId, joinerId);
	});

	it('starts the source at a plain position below its floor and writes no certification', async () => {
		const copy = await sourceCopy();
		const joined = await stampSnapshotJoin(copy.path, identity());
		await stampDatabaseDirectory(copy.path, { carriesLog: true });
		useNodeName(JOINER);
		const Node = openTable(copy.name);
		const dbis = Node.auditStore.rootStore.dbisDb;
		const sourceRow = dbis.getSync([SEQ, 0]);
		assert.strictEqual(sourceRow.seqId, positionBefore(copy.floor));
		// the snapshot holds every row the source has of its own generation: a mark of that, not a floor or a start
		assert.strictEqual(typeof joined.sourceGeneration, 'string');
		assert.deepStrictEqual(
			sourceRow.nodes.map((node) => ({ ...node })),
			[{ id: 0, wholeByCopy: [joined.sourceGeneration, sourceRow.seqId] }]
		);
		assert.ok(positionBefore(copy.floor) < copy.floor);
		// the peer's row is the source's, less what the peer relayed back of the source's own writes
		const peerRow = dbis.getSync([SEQ, copy.peerId]);
		assert.strictEqual(peerRow.seqId, copy.peerVersion);
		assert.deepStrictEqual(
			peerRow.nodes.map((node) => ({ ...node })),
			[
				{
					id: copy.peerId,
					originLogKey: copy.peerVersion,
					closedFloor: copy.peerVersion,
					originGeneration: 'g',
					certifiedFrom: 0,
				},
			]
		);
		assert.strictEqual(captureCertifiedFloors(Node.auditStore, dbis), undefined);
	});

	it('removes the state the caller names as the source node’s own, and moves its purge bound with its log', async () => {
		const copy = await sourceCopy({
			prepare: (Node) =>
				commitAuditMetadata(
					Node.auditStore,
					() => [
						[
							PURGE_BOUNDS,
							pack({
								epoch: 0,
								trackedFrom: 0,
								cutoff: 0,
								observedAt: 5,
								logs: { local: [7, 5, 9], [PEER]: [1, 5, 2] },
								positions: { local: [1, 20] },
							}),
						],
					],
					'test purge bounds'
				),
		});
		await stampSnapshotJoin(copy.path, identity());
		// as the stamp left it: an open store keeps its bounds current
		const root = openRocksDatabase(copy.path, { disableWAL: false });
		let bounds;
		try {
			bounds = unpack(root.getBinarySync(PURGE_BOUNDS));
		} finally {
			root.close();
		}
		assert.deepStrictEqual(bounds.logs[SOURCE], [7, 5, 9]);
		assert.deepStrictEqual(bounds.logs[PEER], [1, 5, 2]);
		assert.deepStrictEqual(bounds.positions[SOURCE], [1, 20]);
		assert.strictEqual('local' in bounds.logs, false);
		assert.strictEqual('local' in bounds.positions, false);
		await stampDatabaseDirectory(copy.path, { carriesLog: true });
		useNodeName(JOINER);
		const Node = openTable(copy.name);
		const dbis = Node.auditStore.rootStore.dbisDb;
		assert.strictEqual(dbis.getSync(NODE_LOCAL), undefined);
		assert.strictEqual(dbis.getSync([NODE_LOCAL, PEER]), undefined);
	});

	it('is the same join when run again, and refuses a source the copy is not of', async () => {
		const copy = await sourceCopy();
		const first = await stampSnapshotJoin(copy.path, identity());
		assert.deepStrictEqual(await stampSnapshotJoin(copy.path, identity()), first);
		assert.deepStrictEqual(logNames(copy.name), [PEER, SOURCE]);
		await assert.rejects(stampSnapshotJoin(copy.path, identity({ sourceName: PEER })), SnapshotJoinRefused);
	});

	it('keeps the joining node from minting at or below the floor its log starts from', async () => {
		const copy = await sourceCopy({
			prepare: (Node) =>
				commitAuditMetadata(
					Node.auditStore,
					() => [[Symbol.for('local-issuance-ceiling'), new Uint8Array(new Float64Array([1]).buffer)]],
					'test'
				),
		});
		await stampSnapshotJoin(copy.path, identity());
		await stampDatabaseDirectory(copy.path, { carriesLog: true });
		useNodeName(JOINER);
		const Node = openTable(copy.name);
		assert.ok(readLocalIssuanceCeiling(Node.auditStore) >= copy.floor);
		await Node.put('mine', { id: 'mine', value: 'from-clone' });
		assert.ok(entriesIn(Node, 'local')[0].txnLogKey > copy.floor);
	});

	it('holds the proof that the own log is whole only until a table of the database runs unaudited', async () => {
		const copy = await sourceCopy();
		await stampSnapshotJoin(copy.path, identity());
		await stampDatabaseDirectory(copy.path, { carriesLog: true });
		useNodeName(JOINER);
		const { rootStore } = openTable(copy.name).auditStore;
		assert.strictEqual(ownLogProvenWhole(rootStore), false);
		assert.strictEqual(proveOwnLogWhole(rootStore, true), true);
		assert.strictEqual(ownLogProvenWhole(rootStore), true);
		table({ database: copy.name, table: 'Unlogged', audit: false, attributes: [{ name: 'id', isPrimaryKey: true }] });
		assert.strictEqual(ownLogProvenWhole(rootStore), false);
		assert.strictEqual(proveOwnLogWhole(rootStore, true), false);
	});

	it('lets a waiter learn the proof as soon as the clone records it', async () => {
		const copy = await sourceCopy();
		await stampSnapshotJoin(copy.path, identity());
		await stampDatabaseDirectory(copy.path, { carriesLog: true });
		useNodeName(JOINER);
		const { rootStore } = openTable(copy.name).auditStore;
		const waited = awaitOwnLogProof(rootStore, 30_000);
		setTimeout(() => proveOwnLogWhole(rootStore, true), 50);
		const started = Date.now();
		assert.strictEqual(await waited, true);
		assert.ok(Date.now() - started < 10_000);
		assert.strictEqual(await awaitOwnLogProof(rootStore, 30_000), true);
	});

	it('stops waiting at its deadline, when the proof is revoked, or when told to stop', async () => {
		const copy = await sourceCopy();
		await stampSnapshotJoin(copy.path, identity());
		await stampDatabaseDirectory(copy.path, { carriesLog: true });
		useNodeName(JOINER);
		const { rootStore } = openTable(copy.name).auditStore;
		let started = Date.now();
		assert.strictEqual(await awaitOwnLogProof(rootStore, 300), false);
		assert.ok(Date.now() - started >= 250);
		let stopped = false;
		const waiting = awaitOwnLogProof(rootStore, 30_000, () => stopped);
		setTimeout(() => (stopped = true), 50);
		started = Date.now();
		assert.strictEqual(await waiting, false);
		assert.ok(Date.now() - started < 10_000);
		const revoked = awaitOwnLogProof(rootStore, 30_000);
		setTimeout(() => proveOwnLogWhole(rootStore, false), 50);
		started = Date.now();
		assert.strictEqual(await revoked, false);
		assert.ok(Date.now() - started < 10_000);
		assert.strictEqual(ownLogProvenWhole(rootStore), false);
	});

	it('proves nothing for a database with an unaudited table', async () => {
		const copy = await sourceCopy();
		useNodeName(SOURCE);
		const { rootStore } = openTable(copy.name).auditStore;
		assert.strictEqual(proveOwnLogWhole(rootStore, false), false);
		assert.strictEqual(proveOwnLogWhole(rootStore, true), false);
	});

	it('keeps a base copy reservation the source found dead as it took the snapshot', async () => {
		const reservation = [Symbol.for('copyBound'), 1, 'reserved', 'dead-pass'];
		const copy = await sourceCopy({ prepare: (Node, dbis) => dbis.put(reservation, { 1: 5 }) });
		await stampSnapshotJoin(copy.path, identity({ deadCopyReservations: [[1, 'dead-pass']] }));
		await stampDatabaseDirectory(copy.path, { carriesLog: true });
		useNodeName(JOINER);
		const Node = openTable(copy.name);
		// the reservation still voids certification below its bound on the joining node
		assert.deepStrictEqual({ ...Node.auditStore.rootStore.dbisDb.getSync(reservation) }, { 1: 5 });
	});

	it('keeps the cursor of a base copy the source found dead, so this node resumes that copy as the source would', async () => {
		const cursorKey = [Symbol.for('copyCursor'), 1];
		const cursor = { copyStartTime: 1, currentTable: 'Item', afterKey: 'k-9' };
		const copy = await sourceCopy({
			prepare: async (Node, dbis) => {
				await dbis.put([Symbol.for('copyBound'), 1, 'reserved', 'dead-pass'], { 1: 5 });
				await dbis.put(cursorKey, cursor);
			},
		});
		await stampSnapshotJoin(copy.path, identity({ deadCopyReservations: [[1, 'dead-pass']] }));
		await stampDatabaseDirectory(copy.path, { carriesLog: true });
		useNodeName(JOINER);
		const Node = openTable(copy.name);
		assert.deepStrictEqual({ ...Node.auditStore.rootStore.dbisDb.getSync(cursorKey) }, cursor);
	});

	it('keeps the mark of the base copies the copy holds, whatever this node receives afterwards', async () => {
		const PASS = [Symbol.for('copyPass')];
		const received = await sourceCopy({ prepare: (Node, dbis) => dbis.put(PASS, { pass: 'before-the-snapshot' }) });
		const joined = await stampSnapshotJoin(received.path, identity());
		assert.deepStrictEqual(await stampSnapshotJoin(received.path, identity()), joined);
		await stampDatabaseDirectory(received.path, { carriesLog: true });
		useNodeName(JOINER);
		const Node = openTable(received.name);
		const { rootStore } = Node.auditStore;
		assert.strictEqual(joined.sourceCopies, receivedCopiesMark(rootStore.dbisDb));
		await writeCopyBounds(rootStore, 1, { raise: new Map([[1, 5]]), at: ['reserved', 'own'], begins: 'own' });
		assert.notStrictEqual(receivedCopiesMark(rootStore.dbisDb), joined.sourceCopies);
		assert.strictEqual(readSnapshotJoin(Node.auditStore).sourceCopies, joined.sourceCopies);

		const untouched = await sourceCopy();
		const plain = await stampSnapshotJoin(untouched.path, identity());
		assert.ok(typeof plain.sourceCopies === 'string' && plain.sourceCopies.length > 0);
		assert.notStrictEqual(plain.sourceCopies, joined.sourceCopies);

		// a pass the joining node itself once sent the source is not one its copy can lack
		const own = await sourceCopy({
			prepare: (Node, dbis) =>
				dbis.put(PASS, { pass: 'sent-by-the-joiner', from: JOINER, before: 'before-the-snapshot' }),
		});
		assert.strictEqual((await stampSnapshotJoin(own.path, identity())).sourceCopies, joined.sourceCopies);
	});

	describe('refuses, leaving the copy as it was', () => {
		it('a copy with no origin-closed floor', async () => {
			await refused(await sourceCopy({ floor: false }), {}, /no origin-closed floor/, true);
		});
		it('a source name the copy does not hold its own id under', async () => {
			await refused(await sourceCopy(), { sourceName: 'someone-else' }, /not mapped to someone-else/);
		});
		it('a joining name the copy holds logged writes for', async () => {
			await refused(await sourceCopy(), { nodeName: PEER }, /holds a log join-peer wrote to/);
		});
		it('a joining name the source has received from', async () => {
			const copy = await sourceCopy({
				prepare: (Node, dbis) => dbis.put([SEQ, getIdOfRemoteNode(JOINER, Node.auditStore)], { seqId: 1, nodes: [] }),
			});
			await refused(copy, {}, /holds what the source received from join-/);
		});
		it('a joining name a peer relayed writes of', async () => {
			const copy = await sourceCopy({
				prepare: async (Node, dbis) => {
					const peerId = getIdOfRemoteNode(PEER, Node.auditStore);
					const peerRow = await dbis.get([SEQ, peerId]);
					await dbis.put([SEQ, peerId], {
						...peerRow,
						nodes: [...peerRow.nodes, { id: getIdOfRemoteNode(JOINER, Node.auditStore) }],
					});
				},
			});
			await refused(copy, {}, /holds what the source received from join-/);
		});
		it('a joining name the source copied rows of', async () => {
			const copy = await sourceCopy({
				prepare: async (Node, dbis) => {
					const joinerId = getIdOfRemoteNode(JOINER, Node.auditStore);
					await dbis.put([Symbol.for('copyBound'), getIdOfRemoteNode(PEER, Node.auditStore)], { [joinerId]: 900 });
				},
			});
			await refused(copy, {}, /holds what the source received from join-/);
		});
		it('an origin the source had no name for', async () => {
			const copy = await sourceCopy({
				prepare: async (Node) => void getIdOfRemoteNode('unnamed-7@relay', Node.auditStore),
			});
			await refused(copy, { refusedNamePrefixes: ['unnamed-'] }, /no name for \(unnamed-7@relay\)/);
		});
		it('an origin id the copy has no name for', async () => {
			const copy = await sourceCopy({
				prepare: async (Node, dbis) => {
					await dbis.put([Symbol.for('copyBound'), getIdOfRemoteNode(PEER, Node.auditStore)], { 4242: 900 });
				},
			});
			await refused(copy, {}, /origin id 4242, which it has no name for/);
		});
		it('a copy fence from a peer the copy has no name for, or from the joining name', async () => {
			const unnamedFence = await sourceCopy({
				prepare: (Node, dbis) => dbis.put([Symbol.for('copyFence'), 4243], { fence: 900 }),
			});
			await refused(unnamedFence, {}, /origin id 4243, which it has no name for/);
			const joinerFence = await sourceCopy({
				prepare: (Node, dbis) =>
					dbis.put([Symbol.for('copyFence'), getIdOfRemoteNode(JOINER, Node.auditStore)], { fence: 900 }),
			});
			await refused(joinerFence, {}, /holds what the source received from join-/);
			const malformedFence = await sourceCopy({
				prepare: (Node, dbis) => dbis.put([Symbol.for('copyFence'), 'peer'], { fence: 900 }),
			});
			await refused(malformedFence, {}, /copy fence for peer peer, which is not a node id/);
			const scalarFence = await sourceCopy({
				prepare: (Node, dbis) => dbis.put(Symbol.for('copyFence'), { fence: 900 }),
			});
			await refused(scalarFence, {}, /copy fence for peer undefined, which is not a node id/);
		});
		it('a joining name whose log the source has purged empty', async function () {
			if (!isRocksDB) return this.skip();
			const copy = await sourceCopy();
			useNodeName(SOURCE);
			let Node = openTable(copy.name);
			const aged = Date.now() - Node.auditStore.rootStore.useLog('local').getStats().config.retentionMs - 86_400_000;
			assert.strictEqual(await closeDatabase(copy.name, { requireClosed: true }), true);
			const peerLog = join(copy.path, 'transaction_logs', PEER);
			for (const file of readdirSync(peerLog))
				if (file.endsWith('.txnlog')) utimesSync(join(peerLog, file), aged / 1000, aged / 1000);
			Node = openTable(copy.name);
			assert.strictEqual(Node.auditStore.rootStore.useLog(PEER).getStats().fileCount, 0, 'precondition: purged');
			assert.strictEqual(await closeDatabase(copy.name, { requireClosed: true }), true);
			await refused(copy, { nodeName: PEER }, /holds a log join-peer wrote to/);
		});
		it('a copy that already holds a log named for the source', async () => {
			const copy = await sourceCopy();
			mkdirSync(join(copy.path, 'transaction_logs', SOURCE));
			try {
				await refused(copy, {}, /already holds a log/);
			} finally {
				rmSync(join(copy.path, 'transaction_logs', SOURCE), { recursive: true, force: true });
			}
		});
		it('a base copy pass the source reserved and never settled, from a source that did not say it was dead', async () => {
			const copy = await sourceCopy({
				prepare: (Node, dbis) => dbis.put([Symbol.for('copyBound'), 1, 'reserved', 'pass'], { 1: 5 }),
			});
			await refused(copy, {}, /base copy that was never settled/);
		});
		it('a base copy pass the source did not list as dead, for a later snapshot', async () => {
			const copy = await sourceCopy({
				prepare: (Node, dbis) => dbis.put([Symbol.for('copyBound'), 1, 'reserved', 'pass'], { 1: 5 }),
			});
			await refused(copy, { deadCopyReservations: [[1, 'other-pass']] }, /began a base copy/, true);
			await refused(copy, { deadCopyReservations: [] }, /began a base copy/, true);
		});
		it('a record of the base copies the source received that cannot be read', async () => {
			const copy = await sourceCopy({ prepare: (Node, dbis) => dbis.put([Symbol.for('copyPass')], { pass: 7 }) });
			await refused(copy, {}, /unreadable record of the base copies/);
		});
		it('a base copy cursor from a source that did not say which copies were dead', async () => {
			const copy = await sourceCopy({
				prepare: (Node, dbis) => dbis.put([Symbol.for('copyCursor'), 1], { copyStartTime: 1 }),
			});
			await refused(copy, {}, /copyCursor work in flight/);
		});
		it('state the caller names as in flight', async () => {
			await refused(await sourceCopy(), { refusedKeys: ['joinTestNodeLocal'] }, /joinTestNodeLocal work in flight/);
		});
		for (const name of ['local', 'LOCAL', '', '.hidden', 'a/b', 'a\\b', 'a:b', 'a\0b', '__proto__']) {
			it(`the node name ${JSON.stringify(name)}`, async () => {
				const copy = await sourceCopy();
				await refused(copy, { nodeName: name }, /cannot name/);
				await refused(copy, { sourceName: name }, /cannot name/);
			});
		}
		it('a node joining from a copy of itself', async () => {
			await refused(await sourceCopy(), { nodeName: SOURCE }, /copy of itself/);
		});
	});
});
