'use strict';

const testUtils = require('../testUtils');
testUtils.preTestPrep();

const assert = require('node:assert');
const { existsSync, readdirSync, renameSync, rmSync } = require('node:fs');
const { dirname, basename } = require('node:path');
const { Readable } = require('node:stream');
const { closeDatabase, getDatabases, resolveDatabasePath, table } = require('#src/resources/databases');
const { getBlobPathsForDatabaseName } = require('#src/resources/blob');
const { setAnalyticsEnabled } = require('#src/resources/analytics/write');
const { setMainIsWorker } = require('#src/server/threads/manageThreads');
const { transaction } = require('#src/resources/transaction');
const env = require('#src/utility/environment/environmentManager');
const { CONFIG_PARAMS } = require('#src/utility/hdbTerms');
const { clearThisNodeName } = require('#src/server/nodeName');
const { getThisNodeId, exportIdMapping, getIdOfRemoteNode } = require('#src/resources/nodeIdMapping');
const { copyPassLockKey } = require('#src/resources/subscriptionCheckpoint');
const { persistOriginClosedFloor, readSnapshotJoin } = require('#src/resources/auditStore');
const { certifyOriginFloor } = require('#src/resources/originClosedFloor');
const { backupDirForDatabase, createBackupStream, restoreStagedOnline } = require('#src/dataLayer/rocksdbBackup');
const {
	restoreJoinSnapshot,
	restoreStagedArchive,
	stageArchive,
	databasesReservedByRestore,
	SnapshotJoinBlocked,
} = require('#src/dataLayer/restoreArchive');
const { readRestoreReceipt, restoreReceiptPath } = require('#src/dataLayer/restoreReceipt');
const { readStagedRecord } = require('#src/dataLayer/archiveStaging');
const restoreChildRunnerModule = require('#js/dataLayer/restoreChildRunner');
const { restoringMarkerPath } = require('#src/dataLayer/restoreMarker');

const describeUnlessLmdb = process.env.HARPER_STORAGE_ENGINE === 'lmdb' ? describe.skip : describe;
const SOURCE = 'snapshot-source';
const JOINER = 'snapshot-joiner';
const SECOND_JOINER = 'snapshot-second-joiner';

describeUnlessLmdb('Restoring another node’s archive as a joining node’s database', function () {
	this.timeout(180000);
	const previousHostname = env.get(CONFIG_PARAMS.NODE_HOSTNAME);
	const created = [];
	let sequence = 0;

	before(async function () {
		testUtils.setupTestDBPath();
		setMainIsWorker(true);
		setAnalyticsEnabled(false);
		await testUtils.ensureSystemTables();
	});
	afterEach(async function () {
		for (const name of created.splice(0)) {
			await closeDatabase(name).catch(() => {});
			const dir = resolveDatabasePath(name);
			rmSync(dir, { recursive: true, force: true });
			rmSync(restoreReceiptPath(dir), { force: true });
			rmSync(restoringMarkerPath(dir), { force: true });
			for (const root of getBlobPathsForDatabaseName(name)) rmSync(root, { recursive: true, force: true });
			rmSync(backupDirForDatabase(name), { recursive: true, force: true });
		}
		useNodeName(previousHostname);
	});
	after(function () {
		setAnalyticsEnabled(true);
	});

	function useNodeName(name) {
		env.setProperty(CONFIG_PARAMS.NODE_HOSTNAME, name);
		clearThisNodeName();
	}
	const definition = (database, extra) => ({
		table: 'Items',
		database,
		audit: true,
		attributes: [{ name: 'id', isPrimaryKey: true }, { name: 'label' }],
		...extra,
	});

	function applyFromOrigin(Items, id, nodeId) {
		const version = Date.now() - 60_000;
		const context = { source: {}, sourceApply: true, timestamp: version };
		return transaction(context, async () => {
			const resource = await Items.getResource(id, context);
			return resource._writeUpdate(id, { id, label: 'from-origin' }, true, { isNotification: true, nodeId, version });
		});
	}
	async function sourceArchive({ floor = true, replicate, prepare } = {}) {
		useNodeName(SOURCE);
		const name = `join_source_${process.pid}_${++sequence}`;
		created.push(name);
		const Items = table(definition(name, replicate === undefined ? undefined : { replicate }));
		await Items.put({ id: 'a', label: 'from-source' });
		await prepare?.(Items);
		if (floor) {
			const rootStore = Items.auditStore.rootStore;
			let certified = certifyOriginFloor(rootStore);
			for (let retry = 0; certified === null && retry < 100; retry++) certified = certifyOriginFloor(rootStore);
			persistOriginClosedFloor(Items.auditStore, certified);
		}
		return archiveOf(Items, name);
	}
	async function archiveOf(Items, name, forJoin = false) {
		const chunks = [];
		for await (const chunk of createBackupStream(Items.primaryStore.rootStore, name, true, false, forJoin))
			chunks.push(chunk);
		assert.strictEqual(await closeDatabase(name, { requireClosed: true }), true);
		return Buffer.concat(chunks);
	}
	function target() {
		const name = `join_target_${process.pid}_${++sequence}`;
		created.push(name);
		return name;
	}
	const identity = { sourceName: SOURCE, nodeName: JOINER };
	const stagingLeft = (name) => {
		const dir = resolveDatabasePath(name);
		return readdirSync(dirname(dir)).filter((entry) => entry !== basename(dir) && entry.includes(basename(dir)));
	};

	it('creates the database with the source’s rows under this node’s own id', async function () {
		const archive = await sourceArchive();
		const name = target();
		useNodeName(JOINER);
		const restored = await restoreJoinSnapshot(name, () => Readable.from([archive]), identity);
		assert.strictEqual(restored.adopted, false);
		assert.strictEqual(restored.restart, undefined);
		const Items = getDatabases()[name].Items;
		assert.strictEqual((await Items.get('a')).label, 'from-source');
		const mapping = exportIdMapping(Items.auditStore);
		assert.strictEqual(mapping[SOURCE], 0);
		assert.strictEqual(getThisNodeId(Items.auditStore), mapping[JOINER]);
		assert.ok(mapping[JOINER] > 0);
		assert.strictEqual(readSnapshotJoin(Items.auditStore).source, SOURCE);
		assert.deepStrictEqual(stagingLeft(name), []);
	});

	it('takes no snapshot for a joining node while a base copy still arrives, and names the dead passes it took', async function () {
		let peerId;
		const passes = { live: 'live-pass', dead: 'dead-pass' };
		const reservation = (pass) => [Symbol.for('copyBound'), peerId, 'reserved', pass];
		let rootStore;
		useNodeName(SOURCE);
		const sourceName = `join_source_${process.pid}_${++sequence}`;
		created.push(sourceName);
		const Items = table(definition(sourceName));
		await Items.put({ id: 'a', label: 'from-source' });
		rootStore = Items.auditStore.rootStore;
		let certified = certifyOriginFloor(rootStore);
		for (let retry = 0; certified === null && retry < 100; retry++) certified = certifyOriginFloor(rootStore);
		persistOriginClosedFloor(Items.auditStore, certified);
		peerId = getIdOfRemoteNode('copying-peer', Items.auditStore);
		await rootStore.dbisDb.put(reservation(passes.live), { [peerId]: 5 });
		await rootStore.dbisDb.put(reservation(passes.dead), { [peerId]: 4 });
		const cursorKey = [Symbol.for('copyCursor'), peerId];
		const cursor = { copyStartTime: 1, currentTable: 'Items', afterKey: 'a' };
		await rootStore.dbisDb.put(cursorKey, cursor);
		assert.ok(rootStore.tryLock(copyPassLockKey(passes.live)));
		try {
			assert.throws(
				() => createBackupStream(rootStore, sourceName, true, false, true),
				(error) => error.statusCode === 503 && /receiving a base copy/.test(error.message)
			);
			// an operator's backup is not held up by it
			const ordinary = createBackupStream(rootStore, sourceName, true, false);
			for await (const _chunk of ordinary);
		} finally {
			rootStore.unlock(copyPassLockKey(passes.live));
		}
		const archive = await archiveOf(Items, sourceName, true);
		const name = target();
		useNodeName(JOINER);
		await restoreJoinSnapshot(name, () => Readable.from([archive]), identity);
		const Joined = getDatabases()[name].Items;
		assert.strictEqual((await Joined.get('a')).label, 'from-source');
		assert.deepStrictEqual(
			{ ...Joined.auditStore.rootStore.dbisDb.getSync(reservation(passes.dead)) },
			{ [peerId]: 4 }
		);
		// the dead copy's cursor comes too, so this node resumes that copy as the source would
		assert.deepStrictEqual({ ...Joined.auditStore.rootStore.dbisDb.getSync(cursorKey) }, cursor);
	});

	it('refuses a reservation in a snapshot taken without the dead-pass list, and leaves nothing behind', async function () {
		const archive = await sourceArchive({
			prepare: async (Items) => {
				const peerId = getIdOfRemoteNode('copying-peer', Items.auditStore);
				await Items.auditStore.rootStore.dbisDb.put([Symbol.for('copyBound'), peerId, 'reserved', 'pass'], {
					[peerId]: 5,
				});
			},
		});
		const name = target();
		useNodeName(JOINER);
		await assert.rejects(
			restoreJoinSnapshot(name, () => Readable.from([archive]), identity),
			(error) => error.statusCode === 409 && /never settled/.test(error.message)
		);
		assert.strictEqual(getDatabases()[name], undefined);
		assert.deepStrictEqual(stagingLeft(name), []);
	});

	it('keeps a database an earlier attempt joined from the same node, without asking for the archive', async function () {
		const archive = await sourceArchive();
		const name = target();
		useNodeName(JOINER);
		await restoreJoinSnapshot(name, () => Readable.from([archive]), identity);
		const again = await restoreJoinSnapshot(
			name,
			() => assert.fail('the archive must not be requested again'),
			identity
		);
		assert.strictEqual(again.adopted, true);
		await assert.rejects(
			restoreJoinSnapshot(name, () => assert.fail('requested'), { ...identity, sourceName: 'another-node' }),
			/already exists/
		);
	});

	it('joins from a node that itself joined this way', async function () {
		const fromSource = await sourceArchive();
		const first = target();
		useNodeName(JOINER);
		await restoreJoinSnapshot(first, () => Readable.from([fromSource]), identity);
		const Joined = getDatabases()[first].Items;
		await Joined.put({ id: 'b', label: 'from-joiner' });
		const rootStore = Joined.auditStore.rootStore;
		let certified = certifyOriginFloor(rootStore);
		for (let retry = 0; certified === null && retry < 100; retry++) certified = certifyOriginFloor(rootStore);
		persistOriginClosedFloor(Joined.auditStore, certified);
		const archive = await archiveOf(Joined, first);

		const second = target();
		useNodeName(SECOND_JOINER);
		const chained = { sourceName: JOINER, nodeName: SECOND_JOINER };
		assert.strictEqual((await restoreJoinSnapshot(second, () => Readable.from([archive]), chained)).adopted, false);
		const Items = getDatabases()[second].Items;
		assert.strictEqual((await Items.get('a')).label, 'from-source');
		assert.strictEqual((await Items.get('b')).label, 'from-joiner');
		const joined = readSnapshotJoin(Items.auditStore);
		assert.strictEqual(joined.source, JOINER);
		assert.strictEqual(joined.node, SECOND_JOINER);
	});

	for (const [label, options, pattern] of [
		['records no origin-closed floor', { floor: false }, /no origin-closed floor/],
		['holds a table that does not replicate', { replicate: false }, /do not replicate: Items/],
		[
			'holds a row of an origin id it has no name for',
			{ prepare: (Items) => applyFromOrigin(Items, 'stray', 4242) },
			/origin id 4242, which it has no name for/,
		],
		[
			'holds a row under the id the joining node would take',
			{
				prepare: (Items) =>
					applyFromOrigin(Items, 'stray', Math.max(...Object.values(exportIdMapping(Items.auditStore))) + 1),
			},
			/which snapshot-joiner takes/,
		],
	]) {
		it(`leaves nothing behind when the archive ${label}`, async function () {
			const archive = await sourceArchive(options);
			const name = target();
			useNodeName(JOINER);
			await assert.rejects(
				restoreJoinSnapshot(name, () => Readable.from([archive]), identity),
				pattern
			);
			assert.strictEqual(existsSync(resolveDatabasePath(name)), false);
			assert.strictEqual(getDatabases()[name], undefined);
			assert.deepStrictEqual(stagingLeft(name), []);
		});
	}

	it('finishes an attempt that died while installing the database, from what it staged', async function () {
		const archive = await sourceArchive();
		const name = target();
		const dir = resolveDatabasePath(name);
		useNodeName(JOINER);
		const original = restoreChildRunnerModule.runRestoreChild;
		restoreChildRunnerModule.runRestoreChild = async (command, args, options) => {
			if (command !== 'apply-and-prove') return original(command, args, options);
			options.beforeDestruction();
			const engine = readStagedRecord(args.stagingDir).parts[0];
			renameSync(engine.staged, engine.destination);
			throw new Error('The restore child running apply-and-prove exited on SIGKILL without a result');
		};
		try {
			await assert.rejects(
				restoreJoinSnapshot(name, () => Readable.from([archive]), identity),
				SnapshotJoinBlocked
			);
		} finally {
			restoreChildRunnerModule.runRestoreChild = original;
		}
		assert.strictEqual(readRestoreReceipt(dir).receipt?.state, 'applying');
		assert.strictEqual(getDatabases()[name], undefined, 'the half-installed database stays blocked');
		assert.ok(databasesReservedByRestore().includes(name));
		await assert.rejects(
			restoreJoinSnapshot(name, () => assert.fail('requested'), { ...identity, sourceName: 'another-node' }),
			SnapshotJoinBlocked
		);

		const finished = await restoreJoinSnapshot(name, () => assert.fail('requested'), identity);
		assert.strictEqual(finished.adopted, true);
		const Items = getDatabases()[name].Items;
		assert.strictEqual((await Items.get('a')).label, 'from-source');
		assert.strictEqual(readSnapshotJoin(Items.auditStore).source, SOURCE);
		assert.strictEqual(readRestoreReceipt(dir).kind, 'absent');
		assert.strictEqual(databasesReservedByRestore().includes(name), false);
		assert.deepStrictEqual(stagingLeft(name), []);
	});

	it('keeps anything else from creating the database while its archive arrives', async function () {
		const archive = await sourceArchive();
		const name = target();
		useNodeName(JOINER);
		let attempted = false;
		const restored = await restoreJoinSnapshot(
			name,
			() => {
				attempted = true;
				assert.throws(() => table(definition(name)), /being restored or dropped/);
				return Readable.from([archive]);
			},
			identity
		);
		assert.ok(attempted);
		assert.strictEqual(restored.adopted, false);
		assert.strictEqual((await getDatabases()[name].Items.get('a')).label, 'from-source');
	});

	it('leaves a database created after its archive was staged, and removes what it staged', async function () {
		const archive = await sourceArchive();
		const name = target();
		useNodeName(JOINER);
		const databaseDir = resolveDatabasePath(name);
		const { stagingDir } = await stageArchive(Readable.from([archive]), {
			databaseName: name,
			databaseDir,
			blobRoots: getBlobPathsForDatabaseName(name),
			acceptIncompatible: false,
			restoredFrom: 'test',
		});
		const Items = table(definition(name));
		await Items.put({ id: 'mine', label: 'kept' });
		await assert.rejects(
			restoreStagedArchive(
				{
					databaseName: name,
					databaseDir,
					stagingId: basename(stagingDir),
					acceptUnverifiedBlobs: false,
					join: identity,
				},
				(staged) => restoreStagedOnline(name, databaseDir, { ...staged, newDatabaseOnly: true })
			),
			/was created while its snapshot was restored/
		);
		assert.strictEqual((await Items.get('mine')).label, 'kept');
		assert.strictEqual(readRestoreReceipt(databaseDir).kind, 'absent');
		assert.deepStrictEqual(stagingLeft(name), []);
	});

	it('refuses a database that already exists here, before reading the archive', async function () {
		const name = target();
		useNodeName(JOINER);
		table(definition(name));
		await assert.rejects(
			restoreJoinSnapshot(name, () => assert.fail('requested'), identity),
			/already exists/
		);
	});
});
