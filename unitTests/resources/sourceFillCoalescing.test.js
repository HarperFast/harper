require('../testUtils');
const assert = require('node:assert');
const { setTimeout: delay } = require('node:timers/promises');
const { Readable } = require('node:stream');
const { setupTestDBPath } = require('../testUtils');
const { table, closeDatabase, __setReadOnlyModeForTest } = require('#src/resources/databases');
const { setMainIsWorker } = require('#js/server/threads/manageThreads');
const { waitFor } = require('../waitFor.js');
const { RequestTarget } = require('#src/resources/RequestTarget');
const { logger } = require('#src/utility/logging/logger');

describe('Concurrent source misses on one key', function () {
	this.timeout(10000);
	let CoalescingTable;
	let sourceCalls = 0;
	let respond;
	let bursts = [];
	let tryLock;
	let tryLocks = 0;
	const burstFor = (id) => bursts.find((burst) => Object.is(burst.id, id));
	function holdFirstCall(id, waiters) {
		let release;
		const allParked = new Promise((resolve) => (release = resolve));
		bursts = bursts.filter((burst) => !Object.is(burst.id, id));
		const burst = {
			id,
			parked: 0,
			started: false,
			allParked: Promise.race([
				allParked,
				delay(5000).then(() => {
					throw new Error(`only ${burst.parked} of ${waiters} reads parked on the record lock`);
				}),
			]),
			park() {
				if (++this.parked >= waiters) release();
			},
		};
		bursts.push(burst);
	}
	before(function () {
		setupTestDBPath();
		setMainIsWorker(true);
		CoalescingTable = table({
			table: 'SourceFillCoalescingTable',
			database: 'test',
			attributes: [{ name: 'id', isPrimaryKey: true }, { name: 'name' }],
		});
		CoalescingTable.sourcedFrom({
			get(id, context) {
				const attempt = ++sourceCalls;
				const burst = burstFor(id);
				let held = delay(10);
				if (burst && !burst.started) {
					burst.started = true;
					held = burst.allParked;
				}
				return held.then(() => respond(id, attempt, context));
			},
		});
		const { primaryStore } = CoalescingTable;
		tryLock = primaryStore.tryLock;
		primaryStore.tryLock = function (key, onUnlocked) {
			tryLocks++;
			const acquired = tryLock.call(this, key, onUnlocked);
			if (!acquired) burstFor(key)?.park();
			return acquired;
		};
	});
	after(function () {
		CoalescingTable.primaryStore.tryLock = tryLock;
	});
	beforeEach(() => {
		sourceCalls = 0;
		tryLocks = 0;
		bursts = [];
	});
	const concurrentGets = (Table, id, context) => {
		holdFirstCall(id, 19);
		return Promise.allSettled(Array.from({ length: 20 }, () => Table.get(id, context && { ...context })));
	};
	const outcomes = (results, read = (value) => value) =>
		results.map(({ status, value, reason }) => (status === 'fulfilled' ? read(value) : reason.message));
	const settle = (id) => waitFor(() => !CoalescingTable.primaryStore.hasLock(id));

	it('share one source call when the source reports the record missing', async function () {
		respond = () => undefined;
		assert.deepStrictEqual(
			outcomes(await concurrentGets(CoalescingTable, 'missing'), (record) => record ?? null),
			Array(20).fill(null)
		);
		assert.equal(sourceCalls, 1);
	});

	it('do not cache an absent record for the next burst', async function () {
		respond = () => undefined;
		await concurrentGets(CoalescingTable, 'missing-twice');
		await settle('missing-twice');
		await concurrentGets(CoalescingTable, 'missing-twice');
		assert.equal(sourceCalls, 2);
	});

	it('share one source call under noCacheStore and store nothing', async function () {
		respond = (id) => ({ id, name: 'uncached ' + id });
		const results = await concurrentGets(CoalescingTable, 'uncached', { noCacheStore: true });
		assert.deepEqual(
			outcomes(results, (record) => record?.name),
			Array(20).fill('uncached uncached')
		);
		assert.equal(sourceCalls, 1);
		await settle('uncached');
		assert.equal(CoalescingTable.primaryStore.getEntry('uncached'), undefined);
	});

	it('fill the cache for a caching waiter behind a noCacheStore leader', async function () {
		respond = (id) => ({ id, name: 'mixed ' + id });
		holdFirstCall('mixed', 1);
		const [uncached, cached] = await Promise.all([
			CoalescingTable.get('mixed', { noCacheStore: true }),
			CoalescingTable.get('mixed'),
		]);
		assert.deepEqual([uncached?.name, cached?.name], ['mixed mixed', 'mixed mixed']);
		assert.equal(sourceCalls, 2);
		await settle('mixed');
		assert.equal((await CoalescingTable.get('mixed')).name, 'mixed mixed');
		assert.equal(sourceCalls, 2);
	});

	it('do not share a response the source opted out of the cache', async function () {
		respond = (id, attempt, context) => {
			context.noCacheStore = true;
			return { id, name: 'private ' + attempt };
		};
		const results = outcomes(await concurrentGets(CoalescingTable, 'private'), (record) => record?.name);
		assert.equal(sourceCalls, 20);
		assert.equal(new Set(results).size, 20);
	});

	it('do not share a response the source opted out of the cache on a read-only node', async function () {
		respond = (id, attempt, context) => {
			context.noCacheStore = true;
			return { id, name: 'private ' + attempt };
		};
		__setReadOnlyModeForTest(true);
		try {
			const results = outcomes(await concurrentGets(CoalescingTable, 'private-read-only'), (record) => record?.name);
			assert.equal(sourceCalls, 20);
			assert.equal(new Set(results).size, 20);
		} finally {
			__setReadOnlyModeForTest(undefined);
		}
	});

	it('do not share a failure on a read-only node, where a fill shares nothing', async function () {
		respond = () => {
			throw sourceError(500);
		};
		__setReadOnlyModeForTest(true);
		try {
			const results = await concurrentGets(CoalescingTable, 'failing-read-only');
			assert.equal(sourceCalls, 20);
			assert.equal(new Set(results.map(({ reason }) => reason)).size, 20);
		} finally {
			__setReadOnlyModeForTest(undefined);
		}
	});

	it('share one source call and cache the record when the source returns one', async function () {
		respond = (id) => ({ id, name: 'cached ' + id });
		const results = await concurrentGets(CoalescingTable, 'cached');
		assert.deepEqual(
			outcomes(results, (record) => record?.name),
			Array(20).fill('cached cached')
		);
		assert.equal(sourceCalls, 1);
		await settle('cached');
		assert.equal((await CoalescingTable.get('cached')).name, 'cached cached');
		assert.equal(sourceCalls, 1);
	});

	it('share a failed source call with the reads queued behind it', async function () {
		respond = (id, attempt) => {
			if (attempt === 1) throw new Error('first fill fails');
			return { id, name: 'retried ' + id };
		};
		const reasons = (await concurrentGets(CoalescingTable, 'retried')).map(({ reason }) => reason);
		assert.equal(sourceCalls, 1);
		assert.equal(tryLocks, 20, 'no queued read went back for the lock');
		assert.equal(new Set(reasons).size, 1, 'every read rejects with the error the source threw');
		assert.match(reasons[0].message, /^first fill fails while resolving record retried for SourceFillCoalescingTable$/);
	});

	class OriginError extends Error {}
	const sourceError = (statusCode) =>
		Object.assign(new OriginError(`origin answered ${statusCode}`), { statusCode, code: 'ORIGIN_' + statusCode });

	for (const statusCode of [404, 410, 500, 503]) {
		it(`share a ${statusCode} the source throws with the reads queued behind it`, async function () {
			respond = () => {
				throw sourceError(statusCode);
			};
			const reasons = (await concurrentGets(CoalescingTable, `thrown-${statusCode}`)).map(({ reason }) => reason);
			assert.equal(sourceCalls, 1);
			assert.equal(tryLocks, 20, 'no queued read went back for the lock');
			assert.equal(new Set(reasons).size, 1, 'every read rejects with the error the source threw');
			assert.ok(reasons[0] instanceof OriginError);
			assert.equal(reasons[0].statusCode, statusCode);
			assert.equal(reasons[0].code, 'ORIGIN_' + statusCode);
			assert.match(reasons[0].message, new RegExp(`^origin answered ${statusCode} while resolving record`));
		});
	}

	for (const [statusCode, property] of [
		[401, 'statusCode'],
		[403, 'statusCode'],
		[403, 'status'],
		['403', 'statusCode'],
		['403.9', 'statusCode'],
	]) {
		it(`do not share a thrown ${typeof statusCode} ${statusCode} (${property}), which can depend on who asked`, async function () {
			respond = () => {
				throw Object.assign(new OriginError(`origin answered ${statusCode}`), { [property]: statusCode });
			};
			const results = await concurrentGets(CoalescingTable, `denied-${property}-${typeof statusCode}-${statusCode}`);
			assert.equal(sourceCalls, 20);
			assert.ok(results.every(({ reason }) => reason?.[property] === statusCode));
			assert.equal(new Set(results.map(({ reason }) => reason)).size, 20);
		});
	}

	for (const [refusal, refuse] of [
		[
			'throwing a 403',
			() => {
				throw sourceError(403);
			},
		],
		[
			"setting the request's response to 403 and throwing a plain error",
			({ response }) => {
				response.status = 403;
				throw new Error('origin refused');
			},
		],
	]) {
		it(`serve the record to a read with valid credentials that waited on a source ${refusal}`, async function () {
			const askedFor = [];
			const id = `members-only-${refusal.length}`;
			respond = (id, attempt, { requestContext }) => {
				askedFor.push(requestContext.user);
				if (requestContext.user !== 'member') refuse(requestContext);
				return { id, name: 'members only' };
			};
			holdFirstCall(id, 1);
			const target = Object.assign(new RequestTarget(), { id });
			const [visitor, member] = await Promise.allSettled([
				CoalescingTable.get(id, { user: 'visitor', response: {} }),
				CoalescingTable.get(target, { user: 'member', response: {} }),
			]);
			assert.equal(visitor.status, 'rejected');
			assert.equal(member.value?.name, 'members only');
			assert.deepEqual(askedFor, ['visitor', 'member']);
			assert.equal(target.loadedFromSource, true);
		});
	}

	it('clears a reused waiter target disposition when sharing a thrown 404', async function () {
		respond = () => {
			throw sourceError(404);
		};
		const targets = Array.from({ length: 2 }, () =>
			Object.assign(new RequestTarget(), { id: 'thrown-disposition', loadedFromSource: true })
		);
		holdFirstCall('thrown-disposition', 1);
		const results = await Promise.allSettled(targets.map((target) => CoalescingTable.get(target)));
		assert.equal(sourceCalls, 1);
		assert.equal(results[0].reason, results[1].reason);
		assert.equal(results[1].reason.statusCode, 404);
		assert.equal(targets[0].loadedFromSource, true);
		assert.equal(targets[1].loadedFromSource, false);
	});

	for (const [retirement, outcome] of [
		['drop', 404],
		['drop', 410],
		['drop', 503],
		['drop', 'record'],
		['cleanup', 404],
		['cleanup', 503],
		['drop-after-failure', 404],
		['drop-natural-wake', 404],
		['drop-during-close', 404],
		['drop-during-close', 503],
	]) {
		it(`settles retired-table waiters after ${retirement} with source outcome ${outcome}`, async function () {
			const name = `RetiredSourceFill_${retirement.replaceAll('-', '_')}_${outcome}`;
			const overlappingClose = retirement === 'drop-during-close';
			const database = overlappingClose ? `retired_fill_close_${outcome}` : 'test';
			const RetiredTable = table({
				table: name,
				database,
				attributes: [{ name: 'id', isPrimaryKey: true }, { name: 'name' }],
			});
			let answer,
				rejectSource,
				parked = 0,
				calls = 0;
			const gate = new Promise((resolve, reject) => {
				answer = resolve;
				rejectSource = reject;
			});
			RetiredTable.sourcedFrom({
				get() {
					calls++;
					return gate;
				},
			});
			const store = RetiredTable.primaryStore;
			const originalTryLock = store.tryLock;
			const originalGetEntry = store.getEntry;
			const originalCloseMaintenance = RetiredTable.closeMaintenance;
			const originalGetResource = RetiredTable.getResource;
			const originalWarn = logger.warn;
			const warnings = [],
				wakeups = [],
				reads = [];
			const nativeWaiters = new Set();
			const nativeWakeups = new Set();
			let wakeImmediately = retirement === 'drop-natural-wake';
			store.tryLock = function (key, onUnlocked) {
				const acquired = originalTryLock.call(this, key, () => {
					if (wakeImmediately) {
						onUnlocked();
						nativeWakeups.add(onUnlocked);
					} else wakeups.push(onUnlocked);
				});
				if (!acquired) {
					parked++;
					nativeWaiters.add(onUnlocked);
				}
				return acquired;
			};
			logger.warn = (...args) => warnings.push(args.join(' '));
			const targets = Array.from({ length: 60 }, () =>
				Object.assign(new RequestTarget(), { id: 'gone', loadedFromSource: true })
			);
			const failure = sourceError(outcome);
			let dropping, closing, resumeClose;
			let closePaused = false,
				closedStoreReads = 0;
			const closeGate = overlappingClose && new Promise((resolve) => (resumeClose = resolve));
			try {
				reads.push(RetiredTable.get(targets[0]).catch((error) => error));
				await waitFor(() => calls === 1);
				reads.push(...targets.slice(1).map((target) => RetiredTable.get(target).catch((error) => error)));
				await waitFor(() => parked === 59);
				logger.warn('unrelated source-fill warning');
				if (overlappingClose) {
					RetiredTable.closeMaintenance = async function (...args) {
						if (!closePaused) {
							closePaused = true;
							await closeGate;
						}
						return originalCloseMaintenance.apply(this, args);
					};
					closing = closeDatabase(database);
					closing.catch(() => {});
					await waitFor(() => closePaused);
				}
				if (retirement === 'drop-after-failure') {
					rejectSource(failure);
					assert.equal(await reads[0], failure);
				}
				if (retirement === 'cleanup') RetiredTable.cleanup();
				else {
					dropping = RetiredTable.dropTable();
					dropping.catch(() => {});
					await waitFor(() => RetiredTable.getResource !== originalGetResource);
				}
				if (overlappingClose) {
					await dropping;
					const retiredResource = RetiredTable.getResource;
					resumeClose();
					await closing;
					assert.equal(RetiredTable.getResource, retiredResource);
					store.getEntry = function (...args) {
						closedStoreReads++;
						return originalGetEntry.apply(this, args);
					};
				}
				if (outcome === 'record') answer({ id: 'gone', name: 'leader result' });
				else rejectSource(failure);
				const leader = await reads[0];
				if (outcome === 'record') assert.equal(leader.name, 'leader result');
				else assert.equal(leader, failure);
				await dropping;
				if (retirement === 'drop-natural-wake') {
					assert.equal(nativeWaiters.size, targets.length - 1);
					await waitFor(() => [...nativeWaiters].every((wake) => nativeWakeups.has(wake)), 2000);
				}
				assert.deepEqual(
					warnings.filter((warning) => warning.includes(name)),
					[]
				);
				wakeImmediately = true;
				for (const wake of wakeups.splice(0)) wake();
				const results = await Promise.all(reads);
				for (const result of results.slice(1)) {
					assert.equal(result.statusCode, 404);
					assert.match(result.message, /has been dropped or unloaded on this thread/);
					assert.notEqual(result, failure);
				}
				assert.ok(targets.slice(1).every((target) => target.loadedFromSource === false));
				assert.equal(calls, 1);
				if (overlappingClose) assert.equal(closedStoreReads, 0);
				assert.ok(warnings.includes('unrelated source-fill warning'));
			} finally {
				logger.warn = originalWarn;
				resumeClose?.();
				RetiredTable.closeMaintenance = originalCloseMaintenance;
				answer(undefined);
				wakeImmediately = true;
				store.tryLock = originalTryLock;
				store.getEntry = originalGetEntry;
				for (const wake of wakeups.splice(0)) wake();
				await Promise.all(reads);
				const ddlResults = await Promise.allSettled([closing, dropping]);
				for (const result of ddlResults) if (result.status === 'rejected') throw result.reason;
				if (!closing && !dropping) await RetiredTable.dropTable();
			}
		});
	}

	it('share a nested source not-found with the outer reads waiting on it', async function () {
		const OuterTable = table({
			table: 'SourceFillCoalescingOuterTable',
			database: 'test',
			attributes: [{ name: 'id', isPrimaryKey: true }, { name: 'name' }],
		});
		OuterTable.sourcedFrom({
			get: () => CoalescingTable.get('nested-missing'),
		});
		respond = () => {
			throw sourceError(404);
		};
		holdFirstCall('nested-missing', 1);
		const [first, second] = await Promise.allSettled([OuterTable.get('outer-a'), OuterTable.get('outer-b')]);
		assert.equal(sourceCalls, 1);
		assert.equal(first.reason, second.reason);
		assert.equal(first.reason.statusCode, 404);
	});

	it('keep only the failed fetch context on a nested failure that outer reads share', async function () {
		const OuterTable = table({
			table: 'SourceFillCoalescingContextOuterTable',
			database: 'test',
			attributes: [{ name: 'id', isPrimaryKey: true }, { name: 'name' }],
		});
		OuterTable.sourcedFrom({
			get: () => CoalescingTable.get('nested-failing'),
		});
		respond = () => {
			throw sourceError(500);
		};
		holdFirstCall('nested-failing', 2);
		const results = await Promise.allSettled(['outer-a', 'outer-b', 'outer-c'].map((id) => OuterTable.get(id)));
		assert.equal(sourceCalls, 1);
		assert.equal(new Set(results.map(({ reason }) => reason)).size, 1);
		assert.equal(
			results[0].reason.message,
			'origin answered 500 while resolving record nested-failing for SourceFillCoalescingTable'
		);
	});

	it('keep only the failed fetch context when a source reads another key of its own table', async function () {
		respond = (id) => {
			if (id.startsWith('outer-same')) return CoalescingTable.get('inner-same');
			throw sourceError(500);
		};
		holdFirstCall('inner-same', 1);
		const results = await Promise.allSettled([
			CoalescingTable.get('outer-same-a'),
			CoalescingTable.get('outer-same-b'),
		]);
		assert.equal(sourceCalls, 3);
		assert.equal(results[0].reason, results[1].reason);
		assert.equal(
			results[0].reason.message,
			'origin answered 500 while resolving record inner-same for SourceFillCoalescingTable'
		);
	});

	it('keep only the failed fetch context when an outer read joins a fetch of its own table already running', async function () {
		respond = (id) => {
			if (id === 'outer-late') return CoalescingTable.get('inner-running');
			throw sourceError(500);
		};
		holdFirstCall('inner-running', 1);
		const inner = CoalescingTable.get('inner-running');
		await waitFor(() => sourceCalls === 1);
		const [direct, outer] = await Promise.allSettled([inner, CoalescingTable.get('outer-late')]);
		assert.equal(sourceCalls, 2);
		assert.equal(direct.reason, outer.reason);
		assert.equal(
			direct.reason.message,
			'origin answered 500 while resolving record inner-running for SourceFillCoalescingTable'
		);
	});

	it('name the record of a failed fetch whose error another table already reported', async function () {
		const OtherTable = table({
			table: 'SourceFillCoalescingReusedErrorTable',
			database: 'test',
			attributes: [{ name: 'id', isPrimaryKey: true }, { name: 'name' }],
		});
		const reused = sourceError(500);
		OtherTable.sourcedFrom({
			get() {
				throw reused;
			},
		});
		respond = () => {
			throw reused;
		};
		await assert.rejects(CoalescingTable.get('first-report'), / while resolving record first-report for /);
		await delay(5);
		await assert.rejects(OtherTable.get('second-report'), / while resolving record second-report for /);
	});

	for (const [statusCode, optOut] of [
		[500, true],
		[403, false],
	]) {
		it(`do not share a nested ${statusCode} that the nested fetch kept to its own request${optOut ? ' by noCacheStore' : ''}`, async function () {
			const id = `nested-private-${statusCode}`;
			const OuterTable = table({
				table: `SourceFillCoalescingPrivateOuterTable${statusCode}`,
				database: 'test',
				attributes: [{ name: 'id', isPrimaryKey: true }, { name: 'name' }],
			});
			OuterTable.sourcedFrom({
				get: () => CoalescingTable.get(id),
			});
			let outerParked = 0;
			const outerTryLock = OuterTable.primaryStore.tryLock;
			OuterTable.primaryStore.tryLock = function (key, onUnlocked) {
				const acquired = outerTryLock.call(this, key, onUnlocked);
				if (!acquired) outerParked++;
				return acquired;
			};
			let releaseFirst;
			const firstHeld = new Promise((resolve) => (releaseFirst = resolve));
			respond = async (_id, attempt, context) => {
				if (optOut) context.noCacheStore = true;
				if (attempt === 1) await firstHeld;
				throw sourceError(statusCode);
			};
			try {
				const reading = Promise.allSettled([OuterTable.get('outer'), OuterTable.get('outer')]);
				await waitFor(() => outerParked >= 1);
				releaseFirst();
				const [first, second] = await reading;
				assert.equal(sourceCalls, 2);
				assert.equal(first.reason.statusCode, statusCode);
				assert.notEqual(first.reason, second.reason);
				assert.equal(
					first.reason.message,
					`origin answered ${statusCode} while resolving record ${id} for SourceFillCoalescingTable`
				);
			} finally {
				OuterTable.primaryStore.tryLock = outerTryLock;
			}
		});
	}

	it('share a reused error once a fill that kept it private is over', async function () {
		const reused = sourceError(404);
		let optOut = true;
		respond = (id, attempt, context) => {
			if (optOut) context.noCacheStore = true;
			throw reused;
		};
		await assert.rejects(CoalescingTable.get('reused-private'), (reason) => reason === reused);
		await settle('reused-private');
		optOut = false;
		sourceCalls = 0;
		const reasons = (await concurrentGets(CoalescingTable, 'reused-shared')).map(({ reason }) => reason);
		assert.equal(sourceCalls, 1);
		assert.ok(reasons.every((reason) => reason === reused));
	});

	it('serve a record written while the source was failing instead of the failure', async function () {
		let written;
		respond = async () => {
			await written;
			throw sourceError(404);
		};
		const reads = concurrentGets(CoalescingTable, 'raced-by-write');
		// written outside the fill, whose own writes would abort with it
		written = burstFor('raced-by-write').allParked.then(() =>
			CoalescingTable.put('raced-by-write', { id: 'raced-by-write', name: 'written meanwhile' })
		);
		const results = outcomes(await reads, (record) => record?.name);
		assert.equal(sourceCalls, 1);
		assert.equal(results.filter((outcome) => outcome?.startsWith('origin answered 404')).length, 1);
		assert.equal(results.filter((outcome) => outcome === 'written meanwhile').length, 19);
	});

	it('do not share a thrown Response, which each request serves as its own response', async function () {
		respond = () => {
			throw new Response('gone', { status: 404 });
		};
		const reasons = (await concurrentGets(CoalescingTable, 'thrown-response')).map(({ reason }) => reason);
		assert.equal(sourceCalls, 20);
		assert.equal(new Set(reasons).size, 20);
	});

	it('share a not-found error whatever its shape', async function () {
		class PrivateError extends Error {
			#detail = 'private';
			get detail() {
				return this.#detail;
			}
		}
		const shapes = [
			() => Object.defineProperty(new OriginError('origin answered 404'), 'statusCode', { value: 404 }),
			() => Object.assign(new PrivateError('origin answered 404'), { statusCode: 404 }),
			() => Object.assign(new OriginError('origin answered 404'), { statusCode: 404, response: new Response('gone') }),
		];
		for (const [index, shape] of shapes.entries()) {
			respond = () => {
				throw shape();
			};
			sourceCalls = 0;
			const reasons = (await concurrentGets(CoalescingTable, 'shape-' + index)).map(({ reason }) => reason);
			assert.equal(sourceCalls, 1, `shape ${index}`);
			assert.equal(new Set(reasons).size, 1, `shape ${index}`);
			await settle('shape-' + index);
		}
	});

	it('call the source again for a thrown not-found on the next burst', async function () {
		respond = () => {
			throw sourceError(404);
		};
		await concurrentGets(CoalescingTable, 'thrown-twice');
		await settle('thrown-twice');
		await concurrentGets(CoalescingTable, 'thrown-twice');
		assert.equal(sourceCalls, 2);
	});

	it('call the source again for a failure on the next burst', async function () {
		respond = () => {
			throw sourceError(500);
		};
		await concurrentGets(CoalescingTable, 'failed-twice');
		await settle('failed-twice');
		await concurrentGets(CoalescingTable, 'failed-twice');
		assert.equal(sourceCalls, 2);
	});

	for (const statusCode of [404, 500]) {
		it(`do not share a thrown ${statusCode} from a source that opted out of the cache`, async function () {
			respond = (id, attempt, context) => {
				context.noCacheStore = true;
				throw sourceError(statusCode);
			};
			const results = await concurrentGets(CoalescingTable, `private-thrown-${statusCode}`);
			assert.equal(sourceCalls, 20);
			assert.equal(new Set(results.map(({ reason }) => reason)).size, 20);
		});
	}

	it('do not share an abort error from a disconnected leading request with waiting reads', async function () {
		const controller = new AbortController();
		respond = (id, attempt, sourceContext) => {
			if (attempt === 1) {
				const signal = sourceContext.requestContext?.signal;
				assert.ok(signal, 'expected leader signal on requestContext');
				controller.abort(new Error('client disconnected'));
				throw signal.reason;
			}
			return { id, name: 'retried after abort' };
		};
		holdFirstCall('leader-aborted', 1);
		const results = await Promise.allSettled([
			CoalescingTable.get('leader-aborted', { signal: controller.signal }),
			CoalescingTable.get('leader-aborted', {}),
		]);
		assert.equal(sourceCalls, 2);
		assert.equal(results[0].status, 'rejected');
		assert.match(results[0].reason.message, /client disconnected/);
		assert.equal(results[1].status, 'fulfilled');
		assert.equal(results[1].value.name, 'retried after abort');
	});

	it('do not share an abort error across a nested caching table with waiting inner reads', async function () {
		const Outer = table({
			table: 'SourceFillCoalescingAbortOuter',
			database: 'test',
			attributes: [{ name: 'id', isPrimaryKey: true }, { name: 'name' }],
		});
		Outer.sourcedFrom({
			get(id, outerSourceContext) {
				return CoalescingTable.get('nested-aborted-inner', outerSourceContext);
			},
		});
		const controller = new AbortController();
		respond = (id, attempt, innerSourceContext) => {
			if (attempt === 1) {
				const signal = innerSourceContext.requestContext?.requestContext?.signal;
				assert.ok(signal, 'expected outer leader signal on nested requestContext');
				controller.abort(new Error('outer client disconnected'));
				throw signal.reason;
			}
			return { id, name: 'inner retried after outer abort' };
		};
		holdFirstCall('nested-aborted-inner', 1);
		const outerRead = Outer.get('nested-aborted-outer', { signal: controller.signal });
		await waitFor(() => sourceCalls === 1);
		const innerRead = CoalescingTable.get('nested-aborted-inner', {});
		const results = await Promise.allSettled([outerRead, innerRead]);
		assert.equal(sourceCalls, 2);
		assert.equal(results[0].status, 'rejected');
		assert.match(results[0].reason.message, /outer client disconnected/);
		assert.equal(results[1].status, 'fulfilled');
		assert.equal(results[1].value.name, 'inner retried after outer abort');
	});

	it('share a fill that failed after the source answered, and never its record', async function () {
		respond = (id, attempt) => {
			const record = { id, name: 'attempt ' + attempt };
			// a non-extensible record cannot take the record prototype, so the first fill rejects
			return attempt === 1 ? Object.preventExtensions(record) : record;
		};
		const results = await concurrentGets(CoalescingTable, 'non-extensible');
		assert.equal(sourceCalls, 1);
		assert.ok(results.every(({ status }) => status === 'rejected'));
		assert.equal(new Set(results.map(({ reason }) => reason)).size, 1);
	});

	const unreachable = () => Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED', statusCode: 502 });
	const expire = (id) => CoalescingTable.put(id, { id, name: 'stale ' + id }, { expiresAt: 1 });

	it('serve each queued read the stale record its own context allows for a shared failure', async function () {
		await expire('unreachable');
		respond = () => {
			throw unreachable();
		};
		holdFirstCall('unreachable', 19);
		const contexts = [...Array(10).fill(undefined), ...Array(10).fill({ mustRevalidate: true })];
		const results = await Promise.allSettled(
			contexts.map((context) => CoalescingTable.get('unreachable', context && { ...context }))
		);
		assert.equal(sourceCalls, 1);
		assert.deepEqual(
			outcomes(results, (record) => record?.name),
			[
				...Array(10).fill('stale unreachable'),
				...Array(10).fill('connect ECONNREFUSED while resolving record unreachable for SourceFillCoalescingTable'),
			]
		);
	});

	it('serve the stale record for a connection failure whose status is not a number', async function () {
		await expire('unreachable-symbol');
		respond = () => {
			throw Object.assign(unreachable(), { statusCode: undefined, status: Symbol('unreachable') });
		};
		assert.equal((await CoalescingTable.get('unreachable-symbol'))?.name, 'stale unreachable-symbol');
	});

	it('serve the stale record under stale-if-error for a failure that carries its status as status', async function () {
		await expire('unavailable-status');
		respond = () => {
			throw Object.assign(new Error('origin down'), { status: 503 });
		};
		const results = await concurrentGets(CoalescingTable, 'unavailable-status', { staleIfError: true });
		assert.equal(sourceCalls, 1);
		assert.deepEqual(
			outcomes(results, (record) => record?.name),
			Array(20).fill('stale unavailable-status')
		);
	});

	it('pass a thrown Response through under stale-if-error, since REST serves it as the response', async function () {
		await expire('thrown-response-stale');
		const thrown = new Response('down', { status: 503 });
		respond = () => {
			throw thrown;
		};
		await assert.rejects(
			CoalescingTable.get('thrown-response-stale', { staleIfError: true }),
			(reason) => reason === thrown
		);
	});

	it('serve the stale record to the queued reads that accept stale-if-error for a shared 503', async function () {
		await expire('unavailable');
		respond = () => {
			throw sourceError(503);
		};
		holdFirstCall('unavailable', 19);
		const contexts = [...Array(10).fill(undefined), ...Array(10).fill({ staleIfError: true })];
		const results = await Promise.allSettled(
			contexts.map((context) => CoalescingTable.get('unavailable', context && { ...context }))
		);
		assert.equal(sourceCalls, 1);
		assert.deepEqual(
			outcomes(results, (record) => record?.name ?? record),
			[
				...Array(10).fill('origin answered 503 while resolving record unavailable for SourceFillCoalescingTable'),
				...Array(10).fill('stale unavailable'),
			]
		);
	});

	it('do not report a stale record served for a shared failure as just refreshed', async function () {
		await expire('stale-age');
		await delay(50);
		const readAt = Date.now();
		respond = () => {
			throw sourceError(503);
		};
		holdFirstCall('stale-age', 1);
		const contexts = [{ staleIfError: true }, { staleIfError: true }];
		const records = await Promise.all(contexts.map((context) => CoalescingTable.get('stale-age', context)));
		assert.equal(sourceCalls, 1);
		assert.deepEqual(
			records.map((record) => record.name),
			['stale stale-age', 'stale stale-age']
		);
		for (const context of contexts) {
			assert.ok(context.lastRefreshed < readAt, `refreshed ${context.lastRefreshed - readAt}ms after the read began`);
		}
	});

	it('do not share a record whose headers a response would merge into in place', async function () {
		respond = (id, attempt) => ({
			id,
			name: 'enveloped ' + attempt,
			headers: new Headers({ 'x-origin': String(attempt) }),
		});
		const results = outcomes(
			await concurrentGets(CoalescingTable, 'enveloped', { noCacheStore: true }),
			(record) => record?.name
		);
		assert.equal(sourceCalls, 20);
		assert.equal(new Set(results).size, 20);
	});

	it('do not share a record carrying a one-shot stream body', async function () {
		respond = (id, attempt) => ({ id, name: 'streamed ' + attempt, headers: {}, body: new ReadableStream() });
		const results = outcomes(
			await concurrentGets(CoalescingTable, 'streamed', { noCacheStore: true }),
			(record) => record?.name
		);
		assert.equal(sourceCalls, 20);
		assert.equal(new Set(results).size, 20);
	});

	it('do not share a record whose data is a one-shot passthrough stream', async function () {
		respond = (id, attempt) =>
			attempt % 2
				? { id, name: 'piped ' + attempt, contentType: 'text/plain', data: Readable.from(['x']) }
				: {
						id,
						name: 'piped ' + attempt,
						headers: {},
						data: { contentType: 'text/plain', data: Readable.from(['x']) },
					};
		const results = outcomes(
			await concurrentGets(CoalescingTable, 'piped', { noCacheStore: true }),
			(record) => record?.name
		);
		assert.equal(sourceCalls, 20);
		assert.equal(new Set(results).size, 20);
	});

	it('do not share a record holding a one-shot iterator', async function () {
		respond = (id, attempt) =>
			attempt % 2
				? { id, name: 'iterated ' + attempt, headers: {}, data: (async function* () {})() }
				: { id, name: 'iterated ' + attempt, items: { rows: [(async function* () {})()] } };
		const results = outcomes(
			await concurrentGets(CoalescingTable, 'iterated', { noCacheStore: true }),
			(record) => record?.name
		);
		assert.equal(sourceCalls, 20);
		assert.equal(new Set(results).size, 20);
	});

	it('do not share a record whose hazard sits behind a symbol, a hidden key, a hole, a getter or a dead proxy', async function () {
		const shapes = [
			(attempt) => ({ name: 'symbol ' + attempt, data: { [Symbol.asyncIterator]: () => (async function* () {})() } }),
			(attempt) =>
				Object.defineProperty({ name: 'hidden ' + attempt }, 'body', {
					value: new ReadableStream(),
					enumerable: false,
				}),
			(attempt) => ({ name: 'sparse ' + attempt, rows: Object.assign([], { 1_700_000_000: 1 }) }),
			(attempt) => Object.defineProperty({ name: 'getter ' + attempt }, 'late', { get: () => ({}), enumerable: true }),
			(attempt) => ({
				name: 'iterable ' + attempt,
				rows: Object.assign([1], { [Symbol.iterator]: () => [][Symbol.iterator]() }),
			}),
			(attempt) => {
				const { proxy, revoke } = Proxy.revocable([], {});
				revoke();
				return { name: 'revoked ' + attempt, rows: proxy };
			},
		];
		respond = (id, attempt) => Object.assign(shapes[attempt % shapes.length](attempt), { id });
		const results = outcomes(
			await concurrentGets(CoalescingTable, 'hazards', { noCacheStore: true }),
			(record) => record?.name
		);
		assert.equal(sourceCalls, 20);
		assert.equal(new Set(results).size, 20);
	});

	it('share a record of nested plain data, arrays, dates and bytes', async function () {
		respond = (id) => ({
			id,
			name: 'plain ' + id,
			nested: { list: [1, 'a', null, { when: new Date(0) }], bytes: Buffer.from('x') },
			headers: { a: '1' },
			body: 'text',
		});
		const results = outcomes(
			await concurrentGets(CoalescingTable, 'plain', { noCacheStore: true }),
			(record) => record?.name
		);
		assert.equal(sourceCalls, 1);
		assert.deepEqual(results, Array(20).fill('plain plain'));
	});

	it('do not share a record too large to scan within the budget', async function () {
		respond = (id, attempt) => ({
			id,
			name: 'large ' + attempt,
			rows: Array.from({ length: 10_001 }, (_, index) => index),
		});
		const results = outcomes(
			await concurrentGets(CoalescingTable, 'large', { noCacheStore: true }),
			(record) => record?.name
		);
		assert.equal(sourceCalls, 20);
		assert.equal(new Set(results).size, 20);
	});

	it('do not share a record a response could not copy', async function () {
		respond = (id, attempt) => Object.assign(Object.create(null), { id, name: 'bare ' + attempt, headers: { a: '1' } });
		const results = outcomes(
			await concurrentGets(CoalescingTable, 'bare', { noCacheStore: true }),
			(record) => record?.name
		);
		assert.equal(sourceCalls, 20);
		assert.equal(new Set(results).size, 20);
	});

	it('refetch for a caching waiter when a no-store leader finds an expired record absent', async function () {
		let originHasRecord = true;
		respond = (id) => (originHasRecord ? { id, name: 'stale ' + id } : undefined);
		assert.equal((await CoalescingTable.get('stale-absent')).name, 'stale stale-absent');
		await settle('stale-absent');
		await CoalescingTable.invalidate('stale-absent');
		originHasRecord = false;
		sourceCalls = 0;
		holdFirstCall('stale-absent', 1);
		const [uncached, cached] = await Promise.all([
			CoalescingTable.get('stale-absent', { noCacheStore: true }),
			CoalescingTable.get('stale-absent'),
		]);
		assert.deepEqual([uncached ?? null, cached ?? null], [null, null]);
		assert.equal(sourceCalls, 2);
		await settle('stale-absent');
		assert.equal(CoalescingTable.primaryStore.getEntry('stale-absent')?.value, undefined);
	});

	it('keep 0 and -0 apart', async function () {
		respond = (id) => ({ id, name: Object.is(id, -0) ? 'negative zero' : 'zero' });
		const [zero, negativeZero] = await Promise.all([
			concurrentGets(CoalescingTable, 0, { noCacheStore: true }),
			concurrentGets(CoalescingTable, -0, { noCacheStore: true }),
		]);
		assert.deepEqual(
			outcomes(zero, (record) => record?.name),
			Array(20).fill('zero')
		);
		assert.deepEqual(
			outcomes(negativeZero, (record) => record?.name),
			Array(20).fill('negative zero')
		);
		assert.equal(sourceCalls, 2);
	});
});
