require('../testUtils');
const assert = require('node:assert');
const { setTimeout: delay } = require('node:timers/promises');
const { setupTestDBPath } = require('../testUtils');
const { table } = require('#src/resources/databases');
const { THREAD_TYPES } = require('#src/utility/hdbTerms');
const { broadcastToEveryThread, onMessageByType, setMainIsWorker } = require('#src/server/threads/manageThreads');
const { waitFor } = require('../waitFor');
const { MESSAGE_TYPE, startHandoffWorker } = require('./indexHandoffWorkers.js');
const {
	DATABASE,
	COSINE,
	EUCLIDEAN,
	NATIVE,
	ROWS,
	rowId,
	vectorOf,
	declare,
	search,
	assertFindsEveryRow,
	populate,
	contentsOf,
	changeWhileHeld,
	failFinishedReloads,
} = require('./indexHandoffFixture.js');
const { rawIndexEntries, expectedIndexEntries } = require('./nullIndexDamage.js');

const ROUNDS = 3;
const CHANGES = {
	'native plane to JS graph': [NATIVE, COSINE],
	'JS graph to native plane': [COSINE, NATIVE],
	'distance': [COSINE, EUCLIDEAN],
	'quantization': [
		{ ...COSINE, quantization: 'int8' },
		{ ...COSINE, quantization: 'none' },
	],
};

describe('an index build that starts from nothing, with other threads holding the index', function () {
	if (process.env.HARPER_STORAGE_ENGINE === 'lmdb') return;
	this.timeout(120000);
	const started = [];
	const start = async (name) => {
		const worker = await startHandoffWorker(name);
		started.push(worker);
		return worker;
	};

	before(() => {
		setupTestDBPath();
		setMainIsWorker(true);
		onMessageByType(MESSAGE_TYPE, () => {});
	});
	afterEach(() => Promise.all(started.splice(0).map((worker) => worker.stop())));

	for (const [change, [from, to]] of Object.entries(CHANGES)) {
		it(`finds every row after a change of ${change} under writes from other threads`, async () => {
			const workers = await Promise.all([start(), start(), start()]);
			for (let round = 0; round < ROUNDS; round++) {
				const name = `Writers${Object.keys(CHANGES).indexOf(change)}x${round}`;
				await populate(name, from);
				await Promise.all(workers.map((worker) => worker.call('open', { table: name })));
				await Promise.all(
					workers.map((worker, part) =>
						worker.call('startWriting', { table: name, part, parts: workers.length, rows: ROWS })
					)
				);
				const Changed = declare(name, to);
				await Changed.indexingOperation;
				const finished = await Promise.all(workers.map((worker) => worker.call('stopWriting')));
				for (const { writes } of finished) assert.ok(writes > 0);
				await Promise.all(
					workers.map((worker, part) => worker.call('putOpened', { table: name, id: rowId(part), seed: 9000 + part }))
				);
				await assertFindsEveryRow(Changed);
				if (change === 'quantization')
					for (const { value: node } of Changed.indices.vec.getRange({ start: 0, end: Infinity }))
						assert.strictEqual(node.scale, undefined, 'no node is stored quantized');
				for await (const { id, vec } of Changed.search({ select: ['id', 'vec'] }))
					assert.strictEqual((await search(Changed, vec, 5))[0], id, `round ${round}: nearest to the vector of ${id}`);
			}
		});
	}

	it('clears nothing until every thread has settled the commits it staged before the change', async () => {
		const worker = await start();
		const Table = await populate('HeldCommit', COSINE);
		await worker.call('holdCommit', { table: 'HeldCommit' });
		const before = contentsOf(Table.indices.vec);
		const Changed = declare('HeldCommit', EUCLIDEAN);
		await delay(300);
		assert.deepStrictEqual(contentsOf(Changed.indices.vec), before);
		await worker.call('releaseCommit');
		await Changed.indexingOperation;
		await assertFindsEveryRow(Changed);
	});

	it('clears nothing until a thread that failed to reload has done so', async () => {
		const worker = await start();
		await populate('FailedReload', COSINE);
		await worker.call('failReloads', { table: 'FailedReload', times: 2 });
		const Changed = declare('FailedReload', EUCLIDEAN);
		await Changed.indexingOperation;
		assert.strictEqual(worker.events.length, 2);
		for (const { entries } of worker.events) assert.ok(entries > ROWS, `${entries} entries left at a failed reload`);
		await assertFindsEveryRow(Changed);
	});

	for (const [ids, idOf] of Object.entries({ string: rowId, composite: (i) => [1, i] })) {
		it(`keeps no entry of a row that a still fenced thread changed after an admitted one had written it (${ids} ids)`, async () => {
			const worker = await start();
			const name = `UnevenFence${ids}`;
			const declareTagged = (options, tag) =>
				table({
					table: name,
					database: DATABASE,
					attributes: [
						{ name: 'id', isPrimaryKey: true },
						{ name: 'tag', type: 'String', ...tag },
						{ name: 'vec', type: 'Array', indexed: { type: 'HNSW', ...options } },
					],
				});
			const Table = declareTagged(COSINE);
			for (let i = 0; i < ROWS; i++) await Table.put({ id: idOf(i), tag: 'kept', vec: vectorOf(i) });
			await worker.call('open', { table: name });
			await worker.call('holdFence', { table: name });
			const Changed = declareTagged(EUCLIDEAN, { indexed: true });
			await waitFor(() => worker.events.length > 0 && !Changed.indices.vec.awaitingClear, 20000);
			const [moved, gone] = [idOf(ROWS), idOf(ROWS + 1)];
			for (const id of [moved, gone]) await Changed.put({ id, tag: 'old', vec: vectorOf(900) });
			await worker.call('putOpened', { table: name, id: moved, seed: 901, tag: 'new' });
			await worker.call('deleteOpened', { table: name, id: gone });
			await worker.call('releaseFence');
			await Changed.indexingOperation;
			assert.deepStrictEqual(rawIndexEntries(Changed, 'tag'), expectedIndexEntries(Changed, 'tag'));
			const indexed = [...Changed.indices.vec.customIndex.indexedPrimaryKeys()].map(String).sort();
			assert.deepStrictEqual(indexed, Array.from({ length: ROWS + 1 }, (_, i) => String(idOf(i))).sort());
			assert.deepStrictEqual((await search(Changed, vectorOf(901), 5))[0], moved);
		});
	}

	it('answers no query from an entry that a still fenced thread made untrue, whatever bytes its id has', async () => {
		const worker = await start();
		const declareTagged = (options, tag) =>
			table({
				table: 'UnevenFenceBinary',
				database: DATABASE,
				attributes: [
					{ name: 'id', isPrimaryKey: true },
					{ name: 'tag', type: 'String', ...tag },
					{ name: 'vec', type: 'Array', indexed: { type: 'HNSW', ...options } },
				],
			});
		const Table = declareTagged(COSINE);
		await Table.put({ id: 'kept', tag: 'kept', vec: vectorOf(0) });
		await worker.call('open', { table: 'UnevenFenceBinary' });
		await worker.call('holdFence', { table: 'UnevenFenceBinary' });
		const Changed = declareTagged(EUCLIDEAN, { indexed: true });
		await waitFor(() => worker.events.length > 0 && !Changed.indices.vec.awaitingClear, 20000);
		// decodes to a string, which encodes to other bytes
		const moved = [1, Buffer.from([0x80, 0])];
		await Changed.put({ id: moved, tag: 'old', vec: vectorOf(900) });
		assert.strictEqual([...Changed.indices.tag.getRange({ start: 'old', end: 'old\u0001' })].length, 1);
		await worker.call('putOpened', { table: 'UnevenFenceBinary', id: moved, seed: 901, tag: 'new' });
		await worker.call('releaseFence');
		await Changed.indexingOperation;
		const tagged = async (value) => {
			const tags = [];
			const conditions = [{ attribute: 'tag', value }];
			for await (const { tag } of Changed.search({ conditions, select: ['id', 'tag'] })) tags.push(tag);
			return tags;
		};
		assert.deepStrictEqual([await tagged('old'), await tagged('new')], [[], ['new']]);
	});

	it('fences a job worker, and a thread that starts during the build', async () => {
		const job = await start(THREAD_TYPES.JOB);
		const Table = await populate('LateThread', COSINE);
		await job.call('open', { table: 'LateThread' });
		const Changed = await changeWhileHeld(Table, EUCLIDEAN, async (Held) => {
			const before = contentsOf(Held.indices.vec);
			const late = await start();
			await late.call('put', { table: 'LateThread', id: 'late', seed: 900 });
			await job.call('put', { table: 'LateThread', id: 'job', seed: 901 });
			assert.deepStrictEqual(contentsOf(Held.indices.vec), before);
		});
		await Changed.indexingOperation;
		await assertFindsEveryRow(Changed);
		assert.strictEqual((await search(Changed, vectorOf(900), 5))[0], 'late');
		assert.strictEqual((await search(Changed, vectorOf(901), 5))[0], 'job');
	});

	for (const [destination, options] of Object.entries({ 'JS graph': EUCLIDEAN, 'native plane': NATIVE })) {
		it(`lets a job worker search the table it holds once its index is rebuilt as a ${destination}`, async () => {
			const job = await start(THREAD_TYPES.JOB);
			const name = `JobSearch${destination.slice(0, 2)}`;
			await populate(name, COSINE);
			await job.call('open', { table: name });
			assert.strictEqual((await job.call('searchOpened', { table: name, seed: 3 })).length, ROWS);
			const Changed = declare(name, options);
			await Changed.indexingOperation;
			await assertFindsEveryRow(Changed);
			assert.strictEqual((await job.call('searchOpened', { table: name, seed: 3 })).length, ROWS);
		});
	}

	it('lifts the fence of a thread whose reloads failed when its rebuild finished', async () => {
		const worker = await start();
		await populate('FailedFinish', COSINE);
		await worker.call('open', { table: 'FailedFinish' });
		await worker.call('failFinishedReloads', { table: 'FailedFinish', times: 4 });
		const Changed = declare('FailedFinish', NATIVE);
		await Changed.indexingOperation;
		await assertFindsEveryRow(Changed);
		await waitFor(() => worker.events.length === 4, 20000);
		const found = () => worker.call('searchOpened', { table: 'FailedFinish', seed: 3 });
		await waitFor(async () => (await found().catch(() => [])).length === ROWS, 20000);
	});

	it('tells the other threads that a rebuild has finished when its own reload fails', async () => {
		const worker = await start();
		await populate('OwnReloadFailed', COSINE);
		await worker.call('open', { table: 'OwnReloadFailed' });
		const Changed = declare('OwnReloadFailed', NATIVE);
		let failed = 0;
		const restore = failFinishedReloads(Changed, Infinity, () => failed++);
		try {
			await Changed.indexingOperation;
			await assertFindsEveryRow(Changed);
			assert.strictEqual((await worker.call('searchOpened', { table: 'OwnReloadFailed', seed: 3 })).length, ROWS);
			assert.ok(failed > 0);
		} finally {
			restore();
		}
	});

	it('tells the other threads about the index it finished when it cannot record the next one', async () => {
		const worker = await start();
		const declareTagged = (options, tag) =>
			table({
				table: 'PartlyFinished',
				database: DATABASE,
				attributes: [
					{ name: 'id', isPrimaryKey: true },
					{ name: 'vec', type: 'Array', indexed: { type: 'HNSW', ...options } },
					{ name: 'tag', type: 'String', ...tag },
				],
			});
		const Table = declareTagged(COSINE);
		for (let i = 0; i < ROWS; i++) await Table.put({ id: rowId(i), tag: 'kept', vec: vectorOf(i) });
		await worker.call('open', { table: 'PartlyFinished' });
		const { dbisDB } = Table;
		const { putSync } = dbisDB;
		dbisDB.putSync = function (key, row, ...rest) {
			if (key !== 'PartlyFinished/tag' || row.indexingPID) return putSync.call(this, key, row, ...rest);
			delete dbisDB.putSync;
			throw new Error('row write failed for the test');
		};
		const Changed = declareTagged(EUCLIDEAN, { indexed: true });
		await Changed.indexingOperation;
		assert.strictEqual(Changed.dbisDB, dbisDB);
		assert.strictEqual(dbisDB.getSync('PartlyFinished/tag').indexingFailed, true);
		assert.strictEqual(dbisDB.getSync('PartlyFinished/vec').indexingPID, undefined);
		assert.strictEqual((await worker.call('searchOpened', { table: 'PartlyFinished', seed: 3 })).length, ROWS);
	});

	it('counts a thread that never answers only once it has ended, whichever thread asks', async () => {
		const silent = await start();
		const asking = await start();
		let ended = false;
		silent.worker.once('exit', () => (ended = true));
		silent.call('block').catch(() => {});
		const answered = [];
		const asked = [
			broadcastToEveryThread({ type: 'schema', message: { originator: 0 } }, 20000).then(() => answered.push(ended)),
			asking.call('broadcast', { timeout: 20000 }).then(() => answered.push(ended)),
		];
		await delay(200);
		assert.deepStrictEqual(answered, []);
		await silent.stop();
		await Promise.all(asked);
		assert.deepStrictEqual(answered, [true, true]);
	});

	it('tells a thread that arrives while another one fails, reports that failure, and waits for no later arrival', async () => {
		const told = [];
		const failingPort = (threadId, onMessage) => ({
			threadId,
			on() {},
			ref() {},
			unref() {},
			postMessage() {
				told.push(threadId);
				onMessage?.();
				throw new Error(`${threadId} failed`);
			},
		});
		const later = failingPort('later');
		const late = failingPort('late', () => global.threads.push(later));
		const first = failingPort('first', () => global.threads.push(late));
		global.threads.push(first);
		try {
			await assert.rejects(
				broadcastToEveryThread({ type: 'schema', message: { originator: 0 } }, 20000),
				(error) => error.errors.length === 1 && error.errors[0].message.endsWith('first failed')
			);
		} finally {
			for (const port of [first, late, later])
				if (global.threads.includes(port)) global.threads.splice(global.threads.indexOf(port), 1);
		}
		assert.deepStrictEqual(told, ['first', 'late']);
	});
});
