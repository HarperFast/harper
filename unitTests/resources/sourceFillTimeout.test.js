'use strict';

require('../testUtils');
const assert = require('node:assert');
const { setTimeout: delay } = require('node:timers/promises');
const { setupTestDBPath } = require('../testUtils');
const { waitFor } = require('../waitFor.js');
const { table, getDatabases, __setReadOnlyModeForTest } = require('#src/resources/databases');
const { setSourceFillLockTimeoutForTesting } = require('#src/resources/Table');
const { setMainIsWorker } = require('#js/server/threads/manageThreads');
const { logger } = require('#src/utility/logging/logger');
const { RocksDatabase } = require('@harperfast/rocksdb-js');
const { version } = require('../../package.json');

describe('Source fill timeout', function () {
	const TIMEOUT = 300;
	const isLmdb = process.env.HARPER_STORAGE_ENGINE === 'lmdb';
	this.timeout(20 * TIMEOUT);
	let TimeoutTable;
	let sourceCalls;
	let pendingCalls;
	let answer;
	let reads;
	let parked;
	let warnings;
	let originalWarn;
	const read = (id, context, Table = TimeoutTable) => {
		const reading = Table.get(id, context);
		reads.push([id, reading]);
		return reading;
	};
	const settled = (reading) =>
		reading.then(
			(value) => ({ value, at: performance.now() }),
			(reason) => ({ reason, at: performance.now() })
		);
	const burst = (id, contexts) => {
		const outcomes = contexts.map((context) => settled(read(id, context && { ...context })));
		return waitFor(() => parked >= contexts.length - 1).then(() => Promise.all(outcomes));
	};
	const timedOutMessage = (id) =>
		new RegExp(
			`^Timed out after ${TIMEOUT / 1000} seconds waiting for the record from its source while resolving record ${id} for SourceFillTimeout$`
		);
	before(function () {
		setupTestDBPath();
		setMainIsWorker(true);
		TimeoutTable = table({
			table: 'SourceFillTimeout',
			database: 'test',
			attributes: [{ name: 'id', isPrimaryKey: true }, { name: 'name' }],
		});
		getDatabases();
		TimeoutTable.sourcedFrom(
			{
				get(id, context) {
					sourceCalls++;
					return answer
						? answer(id, context)
						: new Promise((resolve, reject) => pendingCalls.push({ resolve, reject }));
				},
			},
			{ timeout: TIMEOUT / 1000 }
		);
		const store = TimeoutTable.primaryStore;
		const tryLock = store.tryLock;
		store.tryLock = function (key, onUnlocked) {
			const acquired = tryLock.call(this, key, onUnlocked);
			if (!acquired) parked++;
			return acquired;
		};
	});
	beforeEach(function () {
		sourceCalls = 0;
		pendingCalls = [];
		answer = undefined;
		reads = [];
		parked = 0;
		warnings = [];
		originalWarn = logger.warn;
		logger.warn = (...args) => warnings.push(args.map((arg) => arg?.message ?? String(arg)).join(' '));
	});
	afterEach(async function () {
		if (originalWarn) logger.warn = originalWarn;
		if (pendingCalls) {
			for (const call of pendingCalls) call.resolve(undefined);
		}
		if (reads) {
			await Promise.allSettled(reads.map(([, reading]) => reading));
			if (TimeoutTable?.primaryStore) {
				await waitFor(() => !reads.some(([id]) => TimeoutTable.primaryStore.hasLock(id)), {
					message: 'a fill did not finish',
				});
			}
		}
		await TimeoutTable?.primaryStore?.committed;
	});

	it('fails a read whose source never answers with a 504 once its timeout passes', async function () {
		const started = performance.now();
		const { reason, at } = await settled(read('silent'));
		assert.equal(reason.statusCode, 504);
		assert.match(reason.message, timedOutMessage('silent'));
		assert.ok(at - started >= TIMEOUT - 5, `failed after ${at - started}ms`);
		assert.ok(at - started < TIMEOUT + 1000, `failed after ${at - started}ms`);
		assert.equal(sourceCalls, 1);
	});

	it('times out every read queued on a source that never answers together, with one source call', async function () {
		const results = await burst('silent-burst', Array(20).fill(undefined));
		assert.equal(sourceCalls, 1);
		assert.equal(new Set(results.map(({ reason }) => reason)).size, 1, 'every read rejects with one error');
		assert.equal(results[0].reason.statusCode, 504);
		const times = results.map(({ at }) => at);
		assert.ok(Math.max(...times) - Math.min(...times) < 500, 'the reads time out together');
	});

	for (const outcome of ['answer', 'failure']) {
		it(`times out a read whose source ${outcome} lands after the timeout but before its timer runs`, async function () {
			// the source settles in an immediate that runs past the deadline, before the next timers phase
			answer = (id) =>
				new Promise((resolve, reject) =>
					setImmediate(() => {
						const until = performance.now() + TIMEOUT + 50;
						while (performance.now() < until);
						if (outcome === 'answer') resolve({ id, name: 'just too late' });
						else reject(Object.assign(new Error('origin broke just too late'), { statusCode: 503 }));
					})
				);
			const { reason } = await settled(read('just-too-late-' + outcome));
			assert.equal(reason?.statusCode, 504);
			assert.match(reason.message, timedOutMessage('just-too-late-' + outcome));
			if (outcome === 'failure') {
				assert.ok(
					warnings.some(
						(warning) => /failed after timing out/.test(warning) && /origin broke just too late/.test(warning)
					),
					`expected late-failure warning, got: ${warnings.join(' | ')}`
				);
			}
		});
	}

	it('caches an answer that arrives after the timeout', async function () {
		const { reason } = await settled(read('late'));
		assert.equal(reason.statusCode, 504);
		pendingCalls[0].resolve({ id: 'late', name: 'late answer' });
		await waitFor(() => TimeoutTable.primaryStore.getEntry('late')?.value?.name === 'late answer');
		assert.equal((await read('late')).name, 'late answer');
		assert.equal(sourceCalls, 1);
	});

	it('calls the source again for a read after a fill timed out', async function () {
		await settled(read('again'));
		const second = read('again');
		await waitFor(() => sourceCalls === 2);
		pendingCalls[1].resolve({ id: 'again', name: 'second fill' });
		assert.equal((await second).name, 'second fill');
	});

	it("does not let a timed-out fill's late failure release the next fill's lock", async function () {
		await settled(read('handover'));
		const second = read('handover');
		await waitFor(() => sourceCalls === 2);
		pendingCalls[0].reject(Object.assign(new Error('the first fill failed late'), { statusCode: 500 }));
		await delay(50);
		assert.equal(TimeoutTable.primaryStore.hasLock('handover'), true, 'the second fill still holds the lock');
		const third = read('handover');
		await delay(50);
		assert.equal(sourceCalls, 2, 'a third read waits for the second fill');
		pendingCalls[1].resolve({ id: 'handover', name: 'second fill' });
		assert.equal((await second).name, 'second fill');
		assert.equal((await third).name, 'second fill');
	});

	it('does not let a timed-out revalidation that answers late delete a record a later fill stored', async function () {
		await TimeoutTable.put('revalidated', { id: 'revalidated', name: 'original' }, { expiresAt: 1 });
		const { reason } = await settled(read('revalidated'));
		assert.equal(reason.statusCode, 504);
		const second = read('revalidated');
		await waitFor(() => sourceCalls === 2);
		pendingCalls[1].resolve({ id: 'revalidated', name: 'second fill' });
		assert.equal((await second).name, 'second fill');
		await waitFor(() => TimeoutTable.primaryStore.getEntry('revalidated')?.value?.name === 'second fill');
		const traces = [];
		const originalTrace = logger.trace;
		logger.trace = (...args) => traces.push(String(args[0]));
		try {
			pendingCalls[0].resolve(undefined);
			await waitFor(() =>
				traces.some((trace) => trace.startsWith('Discarding resolved record from source with id: revalidated'))
			);
		} finally {
			logger.trace = originalTrace;
		}
		await TimeoutTable.primaryStore.committed;
		assert.equal(TimeoutTable.primaryStore.getEntry('revalidated')?.value?.name, 'second fill');
	});

	it('serves the stale record on a timeout to the reads that accept stale-if-error, and the 504 to the rest', async function () {
		await TimeoutTable.put('stale', { id: 'stale', name: 'stale record' }, { expiresAt: 1 });
		const results = await burst('stale', [...Array(10).fill({ staleIfError: true }), ...Array(10).fill(undefined)]);
		assert.equal(sourceCalls, 1);
		assert.deepEqual(
			results.map(({ value, reason }) => value?.name ?? reason?.statusCode),
			[...Array(10).fill('stale record'), ...Array(10).fill(504)]
		);
	});

	it('times out the reads waiting on a fill whose source answered but whose cache write stalls', async function () {
		const { embedAttributes, userEmbedders } = TimeoutTable;
		let finishEmbedding;
		const embedding = new Promise((resolve) => (finishEmbedding = resolve));
		TimeoutTable.embedAttributes = [{ name: 'vector', embed: { source: 'name' } }];
		TimeoutTable.userEmbedders = { vector: () => embedding };
		try {
			answer = (id) => ({ id, name: 'answered' });
			const results = await burst('stalled-write', Array(20).fill(undefined));
			assert.equal(sourceCalls, 1);
			assert.equal(results[0].value?.name, 'answered', 'the first read has its answer');
			assert.ok(
				results.slice(1).every(({ reason }) => reason?.statusCode === 504),
				'the reads waiting on the stalled write time out'
			);
		} finally {
			finishEmbedding(null);
			TimeoutTable.embedAttributes = embedAttributes;
			TimeoutTable.userEmbedders = userEmbedders;
		}
	});

	it('times out a fill whose source answers but never finishes its body', async function () {
		let finishBody;
		answer = () => ({
			status: 200,
			headers: new Headers({ 'Content-Type': 'application/json' }),
			json: () => new Promise((resolve) => (finishBody = resolve)),
		});
		const { reason } = await settled(read('slow-body'));
		assert.equal(reason.statusCode, 504);
		finishBody({ id: 'slow-body', name: 'late body' });
	});

	it("keeps every queued read on the first fill when the timeout outlasts the reads' lock rechecks", async function () {
		setSourceFillLockTimeoutForTesting(50);
		try {
			const reading = Array.from({ length: 20 }, () => read('long-hold'));
			await waitFor(() => parked >= 19);
			await delay(150);
			assert.equal(sourceCalls, 1);
			pendingCalls[0].resolve({ id: 'long-hold', name: 'answered' });
			assert.deepEqual(
				(await Promise.all(reading)).map((record) => record.name),
				Array(20).fill('answered')
			);
			assert.equal(sourceCalls, 1);
		} finally {
			setSourceFillLockTimeoutForTesting(undefined);
		}
	});

	it('shares a timeout on a read-only node, where a fill shares nothing else', async function () {
		__setReadOnlyModeForTest(true);
		try {
			const results = await burst('read-only', Array(20).fill(undefined));
			assert.equal(sourceCalls, 1);
			assert.ok(results.every(({ reason }) => reason?.statusCode === 504));
		} finally {
			__setReadOnlyModeForTest(undefined);
		}
	});

	it('times out a background refresh, reports it, and refreshes again on a later stale read', async function () {
		const StaleAllowed = class extends TimeoutTable {
			allowStaleWhileRevalidate() {
				return true;
			}
		};
		await TimeoutTable.put('refreshed', { id: 'refreshed', name: 'stale' }, { expiresAt: 1 });
		assert.equal((await read('refreshed', undefined, StaleAllowed)).name, 'stale');
		assert.equal(sourceCalls, 1);
		const { reason } = await settled(read('refreshed'));
		assert.equal(reason.statusCode, 504, 'a read that does not accept stale waits on the refresh');
		await waitFor(() => warnings.some((warning) => timedOutMessage('refreshed').test(warning)), {
			message: 'the timed-out refresh was not reported',
		});
		await waitFor(() => !TimeoutTable.primaryStore.hasLock('refreshed'));
		assert.equal((await read('refreshed', undefined, StaleAllowed)).name, 'stale');
		assert.equal(sourceCalls, 2);
	});

	it('reports a timed-out background refresh even when the read that started it accepts stale-if-error', async function () {
		const StaleAllowed = class extends TimeoutTable {
			allowStaleWhileRevalidate() {
				return true;
			}
		};
		await TimeoutTable.put('refreshed-quietly', { id: 'refreshed-quietly', name: 'stale' }, { expiresAt: 1 });
		assert.equal((await read('refreshed-quietly', { staleIfError: true }, StaleAllowed)).name, 'stale');
		await waitFor(() => warnings.some((warning) => timedOutMessage('refreshed-quietly').test(warning)), {
			message: 'the timed-out refresh was not reported',
		});
	});

	it('reports a background refresh whose source answered but whose cache write stalls', async function () {
		const StaleAllowed = class extends TimeoutTable {
			allowStaleWhileRevalidate() {
				return true;
			}
		};
		await TimeoutTable.put('refresh-stalled', { id: 'refresh-stalled', name: 'stale' }, { expiresAt: 1 });
		const { embedAttributes, userEmbedders } = TimeoutTable;
		let finishEmbedding;
		const embedding = new Promise((resolve) => (finishEmbedding = resolve));
		TimeoutTable.embedAttributes = [{ name: 'vector', embed: { source: 'name' } }];
		TimeoutTable.userEmbedders = { vector: () => embedding };
		try {
			answer = (id) => ({ id, name: 'answered' });
			assert.equal((await read('refresh-stalled', undefined, StaleAllowed)).name, 'stale');
			await waitFor(() => warnings.some((warning) => timedOutMessage('refresh-stalled').test(warning)), {
				message: 'the stalled refresh was not reported',
			});
			assert.equal(warnings.length, 1);
		} finally {
			finishEmbedding(null);
			TimeoutTable.embedAttributes = embedAttributes;
			TimeoutTable.userEmbedders = userEmbedders;
		}
	});

	it('releases the record at once when the fill fails to start, so a queued read fetches for itself', async function () {
		answer = (id) => ({ id, name: 'fetched by the waiter' });
		const failing = {
			get responseHeaders() {
				throw new Error('response headers unreadable');
			},
		};
		const started = performance.now();
		const leader = settled(read('setup-fails', failing));
		const waiter = settled(read('setup-fails'));
		const [first, second] = await Promise.all([leader, waiter]);
		assert.equal(first.reason?.message, 'response headers unreadable');
		assert.equal(second.value?.name, 'fetched by the waiter');
		assert.ok(second.at - started < TIMEOUT, `the waiter answered after ${second.at - started}ms`);
	});

	it("fails a read that waited out its timeout on another thread's fill rather than starting another", async function () {
		if (isLmdb) this.skip();
		const otherThread = new RocksDatabase(TimeoutTable.primaryStore.rootStore.path).open();
		try {
			assert.equal(otherThread.tryLock('elsewhere'), true);
			const started = performance.now();
			const waiting = settled(read('elsewhere'));
			await waitFor(() => parked === 1);
			await delay(TIMEOUT + 50);
			otherThread.unlock('elsewhere');
			const { reason, at } = await waiting;
			assert.equal(reason?.statusCode, 504);
			assert.match(reason.message, timedOutMessage('elsewhere'));
			assert.equal(sourceCalls, 0, 'the read started no fill of its own');
			assert.ok(at - started < 2 * TIMEOUT, `failed after ${at - started}ms`);
		} finally {
			otherThread.close();
		}
	});

	it('stops waiting at its timeout while another thread still holds the record', async function () {
		if (isLmdb) this.skip();
		const otherThread = new RocksDatabase(TimeoutTable.primaryStore.rootStore.path).open();
		try {
			assert.equal(otherThread.tryLock('held-elsewhere'), true);
			const started = performance.now();
			const { reason, at } = await settled(read('held-elsewhere'));
			assert.equal(reason?.statusCode, 504);
			assert.ok(at - started < TIMEOUT + 1000, `failed after ${at - started}ms`);
			assert.equal(otherThread.hasLock('held-elsewhere'), true, 'the other thread still holds the record');
			assert.equal(sourceCalls, 0);
		} finally {
			otherThread.unlock('held-elsewhere');
			otherThread.close();
		}
	});

	it("fetches for itself when another thread's fill ends early with nothing shared", async function () {
		if (isLmdb) this.skip();
		answer = (id) => ({ id, name: 'fetched here' });
		const otherThread = new RocksDatabase(TimeoutTable.primaryStore.rootStore.path).open();
		try {
			assert.equal(otherThread.tryLock('elsewhere-briefly'), true);
			const waiting = read('elsewhere-briefly');
			await waitFor(() => parked === 1);
			await delay(TIMEOUT / 3);
			otherThread.unlock('elsewhere-briefly');
			assert.equal((await waiting).name, 'fetched here');
			assert.equal(sourceCalls, 1);
		} finally {
			otherThread.close();
		}
	});

	it("gives a fetch it starts after waiting on another thread's fill a full timeout, which a read joining it shares", async function () {
		if (isLmdb) this.skip();
		const LONG_TIMEOUT = 1500;
		const otherThread = new RocksDatabase(TimeoutTable.primaryStore.rootStore.path).open();
		TimeoutTable.sourcedFrom(TimeoutTable.source, { timeout: LONG_TIMEOUT / 1000 });
		try {
			assert.equal(otherThread.tryLock('elsewhere-then-slow'), true);
			const leader = read('elsewhere-then-slow');
			await waitFor(() => parked === 1);
			const parkedAt = performance.now();
			await delay((LONG_TIMEOUT * 2) / 3);
			otherThread.unlock('elsewhere-then-slow');
			await waitFor(() => sourceCalls === 1);
			const joiner = read('elsewhere-then-slow');
			await waitFor(() => parked === 2);
			// answer once the leader has spent its whole first timeout, well within the timeout of the fill it leads
			await delay(Math.max(0, parkedAt + LONG_TIMEOUT + 20 - performance.now()));
			pendingCalls[0].resolve({ id: 'elsewhere-then-slow', name: 'slow answer' });
			assert.equal((await leader).name, 'slow answer');
			assert.equal((await joiner).name, 'slow answer');
			assert.equal(sourceCalls, 1);
		} finally {
			TimeoutTable.sourcedFrom(TimeoutTable.source, { timeout: TIMEOUT / 1000 });
			otherThread.close();
		}
	});

	it("keeps a read that waited on another thread's fill on the fill its own thread starts next", async function () {
		if (isLmdb) this.skip();
		const LONG_TIMEOUT = 1500;
		const otherThread = new RocksDatabase(TimeoutTable.primaryStore.rootStore.path).open();
		TimeoutTable.sourcedFrom(TimeoutTable.source, { timeout: LONG_TIMEOUT / 1000 });
		try {
			assert.equal(otherThread.tryLock('elsewhere-then-joined'), true);
			const first = settled(read('elsewhere-then-joined'));
			const second = settled(read('elsewhere-then-joined'));
			await waitFor(() => parked === 2);
			const parkedAt = performance.now();
			await delay((LONG_TIMEOUT * 2) / 3);
			otherThread.unlock('elsewhere-then-joined');
			await waitFor(() => sourceCalls === 1 && parked === 3);
			// answer once both reads have spent their first timeout, within the timeout of the fill one of them leads
			await delay(Math.max(0, parkedAt + LONG_TIMEOUT + 20 - performance.now()));
			pendingCalls[0].resolve({ id: 'elsewhere-then-joined', name: 'joined' });
			assert.equal((await first).value?.name, 'joined');
			assert.equal((await second).value?.name, 'joined');
			assert.equal(sourceCalls, 1);
		} finally {
			TimeoutTable.sourcedFrom(TimeoutTable.source, { timeout: TIMEOUT / 1000 });
			otherThread.close();
		}
	});

	it("adds its record context once to a timed-out wait on another thread's fill that an outer table rethrows", async function () {
		if (isLmdb) this.skip();
		const Outer = table({
			table: 'SourceFillTimeoutOuter',
			database: 'test',
			attributes: [{ name: 'id', isPrimaryKey: true }, { name: 'name' }],
		});
		getDatabases();
		// a distinct outer key: on RocksDB, record locks span the database (harper#4670)
		Outer.sourcedFrom({ get: () => TimeoutTable.get('nested-elsewhere') }, { timeout: 0 });
		const otherThread = new RocksDatabase(TimeoutTable.primaryStore.rootStore.path).open();
		try {
			assert.equal(otherThread.tryLock('nested-elsewhere'), true);
			const waiting = settled(read('outer-of-nested', undefined, Outer));
			await waitFor(() => parked === 1);
			await delay(TIMEOUT + 50);
			otherThread.unlock('nested-elsewhere');
			const { reason } = await waiting;
			assert.equal(reason?.statusCode, 504);
			assert.match(reason.message, timedOutMessage('nested-elsewhere'));
			assert.equal(sourceCalls, 0);
		} finally {
			otherThread.close();
		}
	});

	it('ends a wait at its timeout when another thread takes the record again as it retries', async function () {
		if (isLmdb) this.skip();
		const LONG_TIMEOUT = 1500;
		const otherThread = new RocksDatabase(TimeoutTable.primaryStore.rootStore.path).open();
		TimeoutTable.sourcedFrom(TimeoutTable.source, { timeout: LONG_TIMEOUT / 1000 });
		try {
			assert.equal(otherThread.tryLock('taken-again'), true);
			const started = performance.now();
			const waiting = settled(read('taken-again'));
			await waitFor(() => parked === 1);
			await delay((LONG_TIMEOUT * 2) / 3);
			otherThread.unlock('taken-again');
			assert.equal(otherThread.tryLock('taken-again'), true);
			await waitFor(() => parked === 2);
			const { reason, at } = await waiting;
			assert.equal(reason?.statusCode, 504);
			assert.equal(sourceCalls, 0);
			assert.ok(at - started < LONG_TIMEOUT * 1.5, `failed after ${at - started}ms`);
		} finally {
			TimeoutTable.sourcedFrom(TimeoutTable.source, { timeout: TIMEOUT / 1000 });
			otherThread.unlock('taken-again');
			otherThread.close();
		}
	});

	it('does not call the source for a call still queued when its fill times out', async function () {
		const called = [];
		answer = (id) => {
			called.push(id);
			return new Promise((resolve, reject) => pendingCalls.push({ resolve, reject }));
		};
		const { primaryStore } = TimeoutTable;
		const tryLock = primaryStore.tryLock;
		let queuedId;
		primaryStore.tryLock = function (key, onUnlocked) {
			const acquired = tryLock.call(this, key, onUnlocked);
			if (acquired && key.startsWith('queued-'))
				// after the fill starts and before the queue's next turn, hold the event loop past the timeout
				process.nextTick(() => {
					if (called.includes(key)) return; // the queue was empty, so the source was called at once
					queuedId = key;
					const until = performance.now() + TIMEOUT + 20;
					while (performance.now() < until);
				});
			return acquired;
		};
		try {
			for (let attempt = 0; !queuedId; attempt++) {
				assert.ok(attempt < 10, 'no call was queued');
				for (let index = 0; index < 5; index++) read(`ahead-${attempt}-${index}`).catch(() => {});
				const { reason } = await settled(read('queued-' + attempt));
				assert.equal(reason?.statusCode, 504);
			}
			// the queue is first in, first out: once a later call reaches the source, the queued one has had its turn
			read('after-the-queue').catch(() => {});
			await waitFor(() => called.includes('after-the-queue'));
			assert.ok(!called.includes(queuedId), 'the queued call was dropped');
		} finally {
			primaryStore.tryLock = tryLock;
		}
	});

	describe('the timeout option', function () {
		let optionTable = 0;
		const freshTable = () =>
			table({
				table: `SourceFillTimeoutOption${optionTable++}`,
				database: 'test',
				attributes: [{ name: 'id', isPrimaryKey: true }, { name: 'name' }],
			});

		it('rejects a timeout that is not a non-negative number of seconds before changing the table', function () {
			const Table = freshTable();
			for (const timeout of [-1, 'soon', '', NaN, Infinity, null, {}]) {
				assert.throws(
					() => Table.sourcedFrom({ get() {} }, { timeout, expiration: 60 }),
					/timeout of 'SourceFillTimeoutOption\d+' must be a non-negative number of seconds, got /
				);
			}
			assert.equal(Table.source, undefined);
			assert.equal(Table.sourceOptions, undefined);
			freshTable().sourcedFrom({ get() {} }, { timeout: '1e13' });
		});

		// v5.4 adds no limit unless one is set, so a port that keeps the later default fails here
		const [major, minor] = version.split('.').map(Number);
		const DEFAULT_TIMEOUT = major > 5 || minor >= 5 ? 30 : 0;
		for (const [label, options, seconds] of [
			['no options', undefined, DEFAULT_TIMEOUT],
			['options without one', { expiration: 60 }, DEFAULT_TIMEOUT],
			['a timeout of 45', { timeout: 45 }, 45],
			['a timeout of 0', { timeout: 0 }, 0],
		]) {
			const limit = seconds ? `${seconds} seconds` : 'no limit';
			const { now } = performance;
			const atElapsed = async (elapsedSeconds, act) => {
				performance.now = () => now.call(performance) + elapsedSeconds * 1000;
				try {
					return await act();
				} finally {
					performance.now = now;
				}
			};
			const setUp = () => {
				const Table = freshTable();
				getDatabases();
				const source = {
					get() {
						sourceCalls++;
						return new Promise((resolve, reject) => pendingCalls.push({ resolve, reject }));
					},
				};
				if (options) Table.sourcedFrom(source, options);
				else Table.sourcedFrom(source);
				return Table;
			};
			const [inTime, late] = seconds ? [seconds - 5, seconds + 1] : [5, 3600];

			it(`gives a fetch ${limit} under ${label}`, async function () {
				const Table = setUp();
				const answeredAfter = async (id, elapsedSeconds) => {
					const reading = settled(read(id, undefined, Table));
					await waitFor(() => pendingCalls.length === 1);
					const outcome = await atElapsed(elapsedSeconds, () => {
						pendingCalls.pop().resolve({ id, name: 'answered' });
						return reading;
					});
					await waitFor(() => !Table.primaryStore.hasLock(id));
					return outcome;
				};
				assert.equal((await answeredAfter('in-time', inTime)).value?.name, 'answered');
				const outcome = await answeredAfter('late', late);
				if (seconds) {
					assert.equal(outcome.reason?.statusCode, 504);
					assert.match(outcome.reason.message, new RegExp(`^Timed out after ${seconds} seconds `));
				} else assert.equal(outcome.value?.name, 'answered');
			});

			it(`gives a wait on another thread's fetch ${limit} under ${label}`, async function () {
				if (isLmdb) this.skip();
				const Table = setUp();
				const store = Table.primaryStore;
				const tryLock = store.tryLock;
				store.tryLock = function (key, onUnlocked) {
					const acquired = tryLock.call(this, key, onUnlocked);
					if (!acquired) parked++;
					return acquired;
				};
				const otherThread = new RocksDatabase(store.rootStore.path).open();
				try {
					assert.equal(otherThread.tryLock('elsewhere'), true);
					const reading = settled(read('elsewhere', undefined, Table));
					await waitFor(() => parked === 1);
					const outcome = await atElapsed(late, async () => {
						otherThread.unlock('elsewhere');
						if (!seconds) {
							await waitFor(() => pendingCalls.length === 1);
							pendingCalls.pop().resolve({ id: 'elsewhere', name: 'answered' });
						}
						return reading;
					});
					if (seconds) assert.equal(outcome.reason?.statusCode, 504);
					else assert.equal(outcome.value?.name, 'answered');
					assert.equal(sourceCalls, seconds ? 0 : 1);
				} finally {
					otherThread.close();
				}
				await waitFor(() => !store.hasLock('elsewhere'));
			});
		}

		it('bounds a read queued on a fill that started under a longer timeout by the current one', async function () {
			const Table = freshTable();
			getDatabases();
			const source = {
				get() {
					sourceCalls++;
					return new Promise((resolve, reject) => pendingCalls.push({ resolve, reject }));
				},
			};
			Table.sourcedFrom(source, { timeout: 60 });
			const first = read('lowered', undefined, Table).catch(() => {});
			await waitFor(() => sourceCalls === 1);
			Table.sourcedFrom(source, { timeout: 0.05 });
			const started = performance.now();
			const { reason, at } = await settled(read('lowered', undefined, Table));
			assert.equal(reason?.statusCode, 504);
			assert.ok(at - started < 1000, `failed after ${at - started}ms`);
			pendingCalls[0].resolve(undefined);
			await first;
			await waitFor(() => !Table.primaryStore.hasLock('lowered'));
		});

		it('keeps each subclass source to its own timeout', async function () {
			const Base = freshTable();
			getDatabases();
			const hanging = () => ({
				get() {
					sourceCalls++;
					return new Promise((resolve, reject) => pendingCalls.push({ resolve, reject }));
				},
			});
			const Short = class extends Base {};
			const Long = class extends Base {};
			Short.sourcedFrom(hanging(), { timeout: 0.05 });
			Long.sourcedFrom(hanging(), { timeout: 60 });
			const started = performance.now();
			const short = await settled(read('short', undefined, Short));
			assert.equal(short.reason?.statusCode, 504);
			assert.ok(short.at - started < 1000, `failed after ${short.at - started}ms`);
			const long = read('long', undefined, Long).catch((error) => error);
			await waitFor(() => sourceCalls === 2);
			await delay(150);
			pendingCalls[1].resolve({ id: 'long', name: 'answered' });
			assert.equal((await long).name, 'answered');
			await waitFor(() => !Base.primaryStore.hasLock('short') && !Base.primaryStore.hasLock('long'));
		});

		it('applies the timeout of a repeated registration of the same source, and keeps it when one omits it', async function () {
			const Table = freshTable();
			getDatabases();
			const source = {
				get() {
					sourceCalls++;
					return new Promise((resolve, reject) => pendingCalls.push({ resolve, reject }));
				},
			};
			Table.sourcedFrom(source, { timeout: 60 });
			Table.sourcedFrom(source, { timeout: '0.05' });
			Table.sourcedFrom(source, { expiration: 60 });
			const started = performance.now();
			const { reason, at } = await settled(read('repeated', undefined, Table));
			assert.equal(reason.statusCode, 504);
			assert.ok(at - started < 1000, `failed after ${at - started}ms`);
			await waitFor(() => !Table.primaryStore.hasLock('repeated'));
		});

		it('keeps a configured timeout when a sibling subclass registers the same source without one', async function () {
			const Base = freshTable();
			getDatabases();
			const source = {
				get() {
					sourceCalls++;
					return new Promise((resolve, reject) => pendingCalls.push({ resolve, reject }));
				},
			};
			const Short = class extends Base {};
			const Sibling = class extends Base {};
			Short.sourcedFrom(source, { timeout: 0.05 });
			Sibling.sourcedFrom(source);
			const started = performance.now();
			const { reason, at } = await settled(read('sibling-shared', undefined, Short));
			assert.equal(reason?.statusCode, 504);
			assert.ok(at - started < 1000, `failed after ${at - started}ms`);
			await waitFor(() => !Base.primaryStore.hasLock('sibling-shared'));
		});

		it('applies the timeout of a repeated registration that passes another object of the same name', async function () {
			const Table = freshTable();
			getDatabases();
			const hanging = () => ({
				name: 'Origin',
				get() {
					sourceCalls++;
					return new Promise((resolve, reject) => pendingCalls.push({ resolve, reject }));
				},
			});
			Table.sourcedFrom(hanging(), { timeout: 60 });
			Table.sourcedFrom(hanging(), { timeout: 0.05 });
			const started = performance.now();
			const { reason, at } = await settled(read('renamed', undefined, Table));
			assert.equal(reason?.statusCode, 504);
			assert.ok(at - started < 1000, `failed after ${at - started}ms`);
			await waitFor(() => !Table.primaryStore.hasLock('renamed'));
		});
	});
});
