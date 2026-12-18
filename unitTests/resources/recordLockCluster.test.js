const assert = require('assert');
const { PassThrough } = require('node:stream');
const { setTimeout: delay } = require('node:timers/promises');
const { setupTestDBPath } = require('../testUtils');
const { waitFor } = require('../waitFor');
const { table, databases, resetDatabases } = require('#src/resources/databases');
const { setMainIsWorker } = require('#src/server/threads/manageThreads');
const { transaction } = require('#src/resources/transaction');
const { getIdOfRemoteNode } = require('#src/resources/nodeIdMapping');
const env = require('#src/utility/environment/environmentManager');
const { CONFIG_PARAMS } = require('#src/utility/hdbTerms');
const { clearThisNodeName, getThisNodeName } = require('#src/server/nodeName');
const {
	registerClusterLockTransport,
	unregisterClusterLockTransport,
	writeLockBarrier,
	decodeLockControlPayload,
	homeFor,
	ringKeyFor,
} = require('#src/resources/recordLockCoordinator');
const { LOCAL_ONLY, isLockControlType, readLocalIssuanceCeiling } = require('#src/resources/auditStore');
const { writeKeyId } = require('#src/resources/DatabaseTransaction');
const { IterableEventQueue } = require('#src/resources/IterableEventQueue');
const { ClientError } = require('#src/utility/errors/hdbError');
const { lockAttemptKey } = require('#src/resources/recordLock');
const { createBlob } = require('#src/resources/blob');
require('#src/server/serverHelpers/serverUtilities');

const isLMDB = process.env.HARPER_STORAGE_ENGINE === 'lmdb';

// Cluster record locks (harper#483 Phase 1) against a real table: what the in-memory coordinator
// suite cannot prove — that a control entry encodes, commits, decodes and stays out of every surface
// that reports record activity, and that it does not collide with the holder's own audit entry.
describe('Cluster record locks on a real table (harper#483 Phase 1)', () => {
	let ClusterLockTest;
	let SinkLockTest;
	let NodeLocalLockTest;
	let previousHostname;
	let nextId = 1;
	const id = () => `cluster-lock-${nextId++}`;
	/**
	 * An id this node homes under `homes`. A test that needs a peer IN the home map — the home refuses a
	 * requester the map does not name — must not let the added peer take the key's home with it, or the
	 * lock becomes a remote request the solo transport cannot serve.
	 */
	const idHomedHere = (homes) => {
		for (let i = 0; i < 10_000; i++) {
			const candidate = id();
			// `writeKeyId`, because that is what Table.ts hands the coordinator as `keyIdOf` — hashing the
			// raw id here would pick a different home than the coordinator does.
			const ringKey = ringKeyFor('test', ClusterLockTest.tableName, writeKeyId(candidate));
			if (homeFor(ringKey, homes) === getThisNodeName()) return candidate;
		}
		throw new Error('no id in the first 10000 homes on this node');
	};
	const NODE_NAME = 'lock-test-node';
	const applyFromPeer = async (recordId, timestamp) => {
		const context = { source: {}, timestamp };
		await transaction(context, async () => {
			const resource = await ClusterLockTest.getResource(recordId, context);
			return resource._writeUpdate(recordId, { id: recordId, n: 10 }, true, {
				isNotification: true,
				nodeId: getIdOfRemoteNode('peer-ahead', ClusterLockTest.auditStore),
			});
		});
	};

	before(function () {
		setupTestDBPath();
		setMainIsWorker(true);
		previousHostname = env.get(CONFIG_PARAMS.NODE_HOSTNAME);
		// The coordinator refuses a loopback identity, and a bare test box resolves to one.
		env.setProperty(CONFIG_PARAMS.NODE_HOSTNAME, NODE_NAME);
		clearThisNodeName();
		ClusterLockTest = table({
			table: 'ClusterLockTest',
			database: 'test',
			attributes: [{ name: 'id', isPrimaryKey: true }, { name: 'n' }, { name: 'name' }],
		});
		SinkLockTest = table({
			table: 'SinkLockTest',
			database: 'test',
			attributes: [{ name: 'id', isPrimaryKey: true }, { name: 'n' }],
		});
		NodeLocalLockTest = table({
			table: 'NodeLocalLockTest',
			database: 'test',
			replicate: false,
			attributes: [{ name: 'id', isPrimaryKey: true }, { name: 'n' }],
		});
	});

	after(function () {
		unregisterClusterLockTransport('test', true);
		env.setProperty(CONFIG_PARAMS.NODE_HOSTNAME, previousHostname);
		clearThisNodeName();
	});

	afterEach(function () {
		unregisterClusterLockTransport('test', true);
	});

	/**
	 * Register a transport whose home map names only this node, so every key homes here and a
	 * delegation is granted locally with no message at all. `homes` widens that when a test needs a
	 * peer.
	 *
	 * `grantableAfterMono: -Infinity` waives the §4.3 cold-start quarantine: these coordinators are
	 * built fresh inside a test process that has issued nothing, which is the one case the override
	 * exists for.
	 */
	function useSoloTransport(overrides = {}) {
		registerClusterLockTransport('test', {
			// These transport swaps retain the same owner, even in the mapless refusal test.
			coordinationIncarnation: () => overrides.homeIncarnation ?? 1,
			homeMap: () =>
				overrides.mapless
					? undefined
					: {
							generation: overrides.generation ?? 1,
							homes: overrides.homes ?? [getThisNodeName()],
							homeIncarnation: overrides.homeIncarnation ?? 1,
						},
			grantableAfterMono: overrides.grantableAfterMono ?? -Infinity,
			ownsCoordination: () => overrides.owns ?? true,
			requestDelegation: overrides.requestDelegation ?? (() => Promise.reject(new Error('no peer transport'))),
			recallDelegation: overrides.recallDelegation ?? (() => Promise.resolve()),
			establishLockFreshness:
				overrides.establishLockFreshness ?? (async (_database, _table, _key, dependencies) => dependencies ?? []),
			...overrides.extra,
		});
	}

	/** Every lock control entry currently in a table's transaction log, eagerly materialized. */
	function controlEntries(forTable = ClusterLockTest) {
		const found = [];
		for (const entry of forTable.auditStore.getRange({ start: 1 })) {
			if (entry.tableId !== forTable.tableId || !isLockControlType(entry.type)) continue;
			found.push({
				type: entry.type,
				recordId: entry.recordId,
				version: entry.version,
				extendedType: entry.extendedType,
				structureVersion: entry.structureVersion,
				value: entry.getValue(forTable.primaryStore),
			});
		}
		return found;
	}

	describe('control entries', () => {
		it('writes nothing for a lock/unlock cycle, because the delegation is retained', async function () {
			if (isLMDB) return this.skip();
			useSoloTransport();
			const before = controlEntries().length;
			const recordId = id();
			const record = await ClusterLockTest.lock(recordId, { hold: true, lease: 5000 });
			await record.unlock();
			await delay(50);
			// This is the amortization at the table level: releasing the application lock does not
			// release the delegation, so a node locking the same record repeatedly writes no entries.
			assert.strictEqual(controlEntries().length, before, 'a retained delegation must write nothing');
			for (let i = 0; i < 5; i++) {
				const again = await ClusterLockTest.lock(recordId, { hold: true, lease: 5000 });
				await again.unlock();
			}
			await delay(50);
			assert.strictEqual(controlEntries().length, before);
		});

		it('writes a replicating release with no record id when the delegation is surrendered', async function () {
			if (isLMDB) return this.skip();
			// The asking peer must be IN the home map: a home refuses a requester the map does not name,
			// so a solo map would deny this for the wrong reason.
			const homes = [getThisNodeName(), 'peer-asking'];
			useSoloTransport({ homes });
			const before = controlEntries().length;
			const recordId = idHomedHere(homes);
			const record = await ClusterLockTest.lock(recordId, { hold: true, lease: 5000 });
			await record.unlock();
			// A peer asking for the same key is what makes this node give the delegation up.
			const coordinator = ClusterLockTest.lockCoordinator;
			const reply = await coordinator.onDelegationRequest({
				key: recordId,
				requester: 'peer-asking',
				generation: 1,
				leaseMs: 5000,
			});
			assert.strictEqual(reply.granted, false, 'the key was still delegated here');
			await waitFor(() => controlEntries().some((entry) => entry.type === 'lockRelease'));

			const release = controlEntries().slice(before).at(-1);
			assert.strictEqual(release.type, 'lockRelease');
			assert.strictEqual(release.recordId, null, 'the locked key rides in the payload, not the record id');
			assert.strictEqual(release.extendedType & LOCAL_ONLY, 0, 'control entries must replicate');
			// Zero, because the payload was packed by the private control Packr and carries none of the
			// table's structures. A non-zero value lets the release raise the per-(log, table) structure
			// watermark and take HAS_STRUCTURE_UPDATE, leaving the next real write at that version
			// unflagged for any receiver that learns structures from flagged entries.
			assert.strictEqual(release.structureVersion ?? 0, 0, 'a control entry must not advance table structures');
			const decoded = decodeLockControlPayload(release.type, release.value);
			assert.ok(decoded, 'the payload decodes');
			assert.strictEqual(decoded.key, recordId);
			assert.strictEqual(decoded.requester, NODE_NAME);
			assert.ok(
				Array.isArray(decoded.token) && decoded.token.length === 3,
				'the whole fencing token rides in the payload'
			);
		});

		it('decodes a release payload through the TABLE decoder, not just msgpackr’s default', async function () {
			if (isLMDB) return this.skip();
			// The wire tests unpack with the default `msgpackr`, which is not the reader production uses:
			// the entry comes back through `auditRecord.getValue`, whose decoder repurposes positive
			// fixints 0x40..0x7f as structure ids. An integer record id in 64..127 is exactly that byte
			// range, so if the payload reached that decoder as a bare fixint the whole entry would fail
			// to decode and the release would be silently dropped — leaving the home holding its grant
			// for a full delegation lease on a key nobody is using.
			useSoloTransport();
			const before = controlEntries().length;
			const keys = [64, 100, 127, 63, 128, [64], 'record-64'];
			for (const key of keys)
				await ClusterLockTest.writeLockControlEntry({
					type: 'lockRelease',
					key,
					requester: NODE_NAME,
					token: [1, 1, 1],
				});
			const written = controlEntries().slice(before);
			assert.strictEqual(written.length, keys.length, 'not every control entry landed');
			written.forEach((entry, i) => {
				// The value arrives already decoded, which is the point: the table's decoder read it, and it
				// read the 0x40..0x7f ids as data rather than as a structure header.
				assert.ok(
					Array.isArray(entry.value),
					`the table decoder did not decode the entry for ${JSON.stringify(keys[i])}`
				);
				const decoded = decodeLockControlPayload(entry.type, entry.value);
				assert.ok(decoded, `the payload for key ${JSON.stringify(keys[i])} did not decode`);
				assert.deepStrictEqual(decoded.key, keys[i]);
			});
		});

		it('encodes and decodes >64-bit BigInt release keys through the TABLE decoder', async function () {
			if (isLMDB) return this.skip();
			useSoloTransport();
			const before = controlEntries().length;
			const keys = [
				2n ** 70n + 1n,
				-(2n ** 64n + 1n),
				2n ** 64n,
				-(2n ** 63n) - 1n,
				2n ** 63n,
				-(2n ** 63n),
				[2n ** 70n + 1n, 'composite'],
			];
			for (const key of keys)
				await ClusterLockTest.writeLockControlEntry({
					type: 'lockRelease',
					key,
					requester: NODE_NAME,
					token: [1, 1, 1],
				});
			const written = controlEntries().slice(before);
			assert.strictEqual(written.length, keys.length, 'not every BigInt control entry landed');
			written.forEach((entry, i) => {
				assert.ok(Array.isArray(entry.value), `the table decoder did not decode BigInt entry for ${String(keys[i])}`);
				const decoded = decodeLockControlPayload(entry.type, entry.value);
				assert.ok(decoded, `the payload for BigInt key ${String(keys[i])} did not decode`);
				assert.deepStrictEqual(decoded.key, keys[i]);
			});
		});

		it('does not shadow the holder’s own audit entry at the same timestamp', async function () {
			if (isLMDB) return this.skip();
			const homes = [getThisNodeName(), 'peer-asking'];
			useSoloTransport({ homes });
			const recordId = idHomedHere(homes);
			await ClusterLockTest.put({ id: recordId, n: 0 });
			const before = controlEntries().length;
			const record = await ClusterLockTest.lock(recordId, { hold: true, lease: 5000 });
			record.n = 7;
			await record.save();
			await record.unlock();
			// Make the node give the delegation up, so there is a control entry to check at all.
			await ClusterLockTest.lockCoordinator.onDelegationRequest({
				key: recordId,
				requester: 'peer-asking',
				generation: 1,
				leaseMs: 5000,
			});
			await waitFor(() => controlEntries().slice(before).length > 0);

			const release = controlEntries().slice(before)[0];
			// This is the lookup _writeUpdate's keyed dedup performs. A control entry carrying the locked
			// key would answer it, and the holder's write would be discarded as an already-applied
			// duplicate.
			const atReleaseTime = ClusterLockTest.auditStore.get(release.version, ClusterLockTest.tableId, recordId, 0);
			assert.ok(
				!atReleaseTime || !isLockControlType(atReleaseTime.type),
				'the record’s audit identity space contains no control entry'
			);
			assert.strictEqual((await ClusterLockTest.get(recordId)).n, 7, 'and the holder’s write survived');
		});

		it('commits a replicating barrier ordered after every earlier write, and returns its position', async function () {
			if (isLMDB) return this.skip();
			useSoloTransport();
			const grantedBefore = ClusterLockTest.lockCoordinator.stats.granted;
			const recordId = id();
			await ClusterLockTest.put({ id: recordId, n: 1 });
			let writeVersion;
			for (const entry of ClusterLockTest.auditStore.getRange({ start: 1 }))
				if (entry.tableId === ClusterLockTest.tableId && entry.recordId === recordId) writeVersion = entry.version;
			assert.ok(Number.isFinite(writeVersion), 'the write has an audit entry');
			const before = controlEntries().length;

			const position = await writeLockBarrier('test', 'ClusterLockTest', 1);
			assert.ok(Number.isFinite(position), 'the barrier resolves to a log position');
			assert.ok(position > writeVersion, 'the barrier is ordered after the write committed before it');
			// Order in the log itself, not only in key space: the write is met before the barrier.
			const order = [];
			for (const entry of ClusterLockTest.auditStore.getRange({ start: 1 })) {
				if (entry.tableId !== ClusterLockTest.tableId) continue;
				if (entry.recordId === recordId) order.push('write');
				else if (entry.type === 'lockBarrier' && entry.version === position) order.push('barrier');
			}
			assert.deepStrictEqual(order, ['write', 'barrier']);
			const barrier = controlEntries().slice(before).at(-1);
			assert.strictEqual(barrier.type, 'lockBarrier');
			assert.strictEqual(barrier.version, position, 'the returned position is the entry’s own log key');
			assert.strictEqual(barrier.recordId, null, 'a barrier names no record');
			assert.strictEqual(barrier.extendedType & LOCAL_ONLY, 0, 'replicating it is the fence');
			assert.strictEqual(barrier.structureVersion ?? 0, 0, 'a control entry must not advance table structures');
			const decoded = decodeLockControlPayload(barrier.type, barrier.value);
			assert.ok(decoded && Number.isFinite(decoded.nonce), 'the payload decodes through the table decoder');

			const later = await writeLockBarrier('test', 'ClusterLockTest', 77);
			assert.ok(later > position, 'positions advance with the log');
			assert.strictEqual(
				decodeLockControlPayload('lockBarrier', controlEntries().at(-1).value).nonce,
				77,
				'the entry carries the nonce the caller will match it on'
			);
			for (const nonce of [-1, 1.5, NaN, 2 ** 53])
				await assert.rejects(
					() => writeLockBarrier('test', 'ClusterLockTest', nonce),
					(error) => error.statusCode === 400
				);
			assert.strictEqual(
				ClusterLockTest.lockCoordinator.stats.granted,
				grantedBefore,
				'the coordinator acted on a barrier'
			);
		});

		it('is always this node’s own commit, never the transport’s control writer', async function () {
			if (isLMDB) return this.skip();
			const relayed = [];
			useSoloTransport({ extra: { writeControl: (table, entry) => (relayed.push({ table, entry }), 4242) } });
			const before = controlEntries().length;
			const position = await writeLockBarrier('test', 'ClusterLockTest', 2);
			assert.deepStrictEqual(relayed, [], 'the transport hook was consulted');
			assert.strictEqual(controlEntries().slice(before).at(-1)?.version, position, 'the barrier is in the local log');
		});

		it('rejects, and never throws, when the barrier commits without a position or the writer fails', async function () {
			if (isLMDB) return this.skip();
			useSoloTransport();
			const realWriter = ClusterLockTest.writeLockControlEntry;
			try {
				ClusterLockTest.writeLockControlEntry = () => Promise.resolve(undefined);
				await assert.rejects(
					() => writeLockBarrier('test', 'ClusterLockTest', 3),
					(error) =>
						error.statusCode === 503 && error.retryable === true && /without a log position/.test(error.message)
				);
				for (const bad of [NaN, -1, Infinity]) {
					ClusterLockTest.writeLockControlEntry = () => bad;
					await assert.rejects(() => writeLockBarrier('test', 'ClusterLockTest', 4), /without a log position/);
				}
				ClusterLockTest.writeLockControlEntry = () => {
					throw new Error('the log is not accepting writes');
				};
				const attempt = writeLockBarrier('test', 'ClusterLockTest', 5);
				assert.ok(attempt instanceof Promise);
				await assert.rejects(attempt, /not accepting writes/);
			} finally {
				ClusterLockTest.writeLockControlEntry = realWriter;
			}
		});

		it('rejects a barrier for a table that does not exist', async function () {
			if (isLMDB) return this.skip();
			useSoloTransport();
			await assert.rejects(
				() => writeLockBarrier('test', 'NoSuchLockTable', 6),
				(error) => error.statusCode === 404
			);
		});

		it('admits a recovery-marked grant after the transport writes a barrier and drains to it', async function () {
			if (isLMDB) return this.skip();
			// Retire the table's coordinator without a successor: the replacement must not trust virgin
			// keys, so the first grant it issues carries the recovery marker.
			useSoloTransport();
			const warmUp = await ClusterLockTest.lock(id(), { hold: true, lease: 5000 });
			await warmUp.unlock();
			unregisterClusterLockTransport('test', true);
			assert.strictEqual(ClusterLockTest.lockCoordinator, undefined);

			const recordId = id();
			await ClusterLockTest.put({ id: recordId, n: 41 });
			const calls = [];
			let barrierPosition;
			useSoloTransport({
				establishLockFreshness: async (database, table, _key, dependencies, deadlineMs) => {
					calls.push({ dependencies, deadlineMs });
					if (dependencies !== null) return dependencies;
					// Solo, the only member is this node and its stream is the local log.
					barrierPosition = await writeLockBarrier(database, table, 7);
					await waitFor(() =>
						controlEntries().some((entry) => entry.type === 'lockBarrier' && entry.version === barrierPosition)
					);
					return [[getThisNodeName(), barrierPosition]];
				},
			});
			const record = await ClusterLockTest.lock(recordId, { hold: true, lease: 5000 });
			try {
				assert.strictEqual(calls.length, 1);
				assert.strictEqual(calls[0].dependencies, null, 'the grant carried the recovery marker');
				assert.ok(calls[0].deadlineMs > 0 && Number.isFinite(calls[0].deadlineMs), 'the transport was told its budget');
				assert.ok(Number.isFinite(barrierPosition), 'the transport drained to a barrier');
				assert.strictEqual(record.n, 41, 'the predecessor’s write is visible to the admitted successor');
			} finally {
				await record.unlock();
			}
		});

		it('routes a replicated barrier through the sink as a no-op: no record, no cleared grant', async function () {
			if (isLMDB) return this.skip();
			const { getIdOfRemoteNode } = require('#src/resources/nodeIdMapping');
			const { encodeLockControlPayload } = require('#src/resources/recordLockCoordinator');
			const { unpack } = require('../packageBindings.mts').packageBindings('msgpackr');
			const peerId = getIdOfRemoteNode('peer-barrier', ClusterLockTest.auditStore);
			useSoloTransport({ homes: [NODE_NAME, 'peer-barrier'] });
			const events = new IterableEventQueue();
			SinkLockTest.sourcedFrom(
				{ subscribe: () => events, subscribeOnThisThread: () => true },
				{ intermediateSource: true }
			);
			const recordId = `barrier-${id()}`;
			const coordinator = SinkLockTest.lockCoordinator;
			const grantedBefore = coordinator.stats.granted;
			const granted = await coordinator.onDelegationRequest({
				key: recordId,
				requester: 'peer-barrier',
				generation: 1,
				leaseMs: 5000,
			});
			assert.strictEqual(granted.granted, true);
			events.send({
				type: 'lockBarrier',
				table: 'SinkLockTest',
				id: null,
				value: unpack(encodeLockControlPayload({ type: 'lockBarrier', nonce: 9 })),
				nodeId: peerId,
				timestamp: Date.now(),
			});
			// An ordinary write behind it proves the sink got past the barrier rather than stalling on it.
			const followerId = `${recordId}-after`;
			events.send({
				type: 'put',
				table: 'SinkLockTest',
				id: followerId,
				value: { id: followerId, n: 1 },
				nodeId: peerId,
				timestamp: Date.now(),
			});
			await waitFor(async () => Boolean(await SinkLockTest.get(followerId)));
			assert.strictEqual(coordinator.stats.granted, grantedBefore + 1, 'a barrier cleared a live grant');
			assert.ok(!(await SinkLockTest.get(recordId)), 'no record was written for it');
			coordinator.applyEntry(
				{ type: 'lockRelease', key: recordId, requester: 'peer-barrier', token: granted.token, dependencies: [] },
				'peer-barrier',
				Date.now()
			);
		});

		it('writes nothing for a node-scoped lock', async function () {
			if (isLMDB) return this.skip();
			useSoloTransport();
			const before = controlEntries().length;
			const record = await ClusterLockTest.lock(id(), { hold: true, lease: 5000, scope: 'node' });
			assert.strictEqual(controlEntries().length, before, 'scope:node skips the cluster round entirely');
			await record.unlock();
			assert.strictEqual(controlEntries().length, before);
		});

		it('writes nothing, and behaves as Phase 0, with no transport registered', async function () {
			if (isLMDB) return this.skip();
			const before = controlEntries().length;
			const record = await ClusterLockTest.lock(id(), { hold: true, lease: 5000 });
			assert.strictEqual(controlEntries().length, before);
			assert.strictEqual(await record.unlock(), true);
		});
	});

	describe('fail-closed', () => {
		it('rejects with a retryable 503 when no home map is agreed, and gives the key back', async function () {
			if (isLMDB) return this.skip();
			// No agreed map means no agreed ring. Guessing one from whoever looks reachable is exactly
			// the asymmetric-partition failure a single arbiter per key exists to remove.
			useSoloTransport({ mapless: true });
			const recordId = id();
			await assert.rejects(
				() => ClusterLockTest.lock(recordId, { hold: true, lease: 5000 }),
				(error) => error.statusCode === 503 && error.code === 'LOCK_UNAVAILABLE' && error.retryable === true
			);
			// The native key must not be left held by a round that failed.
			unregisterClusterLockTransport('test', true);
			const recovered = await ClusterLockTest.lock(recordId, { hold: true, lease: 5000, scope: 'node' });
			assert.strictEqual(await recovered.unlock(), true, 'the key was released when the round failed');
		});

		it('rejects on a worker that does not own lock coordination', async function () {
			if (isLMDB) return this.skip();
			useSoloTransport({ owns: false });
			await assert.rejects(
				() => ClusterLockTest.lock(id(), { hold: true, lease: 5000 }),
				(error) => error.statusCode === 503
			);
		});

		it('rejects an explicit cluster scope when no transport is registered', async function () {
			if (isLMDB) return this.skip();
			await assert.rejects(
				() => ClusterLockTest.lock(id(), { hold: true, lease: 5000, scope: 'cluster' }),
				(error) => error.statusCode === 503 && error.code === 'LOCK_UNAVAILABLE'
			);
		});

		it('keeps rejecting after a registered transport disappears', async function () {
			if (isLMDB) return this.skip();
			useSoloTransport();
			const warmUp = await ClusterLockTest.lock(id(), { hold: true, lease: 5000 });
			await warmUp.unlock();
			unregisterClusterLockTransport('test'); // no standalone claim: the database is still clustered
			await assert.rejects(
				() => ClusterLockTest.lock(id(), { hold: true, lease: 5000 }),
				(error) => error.statusCode === 503,
				'a transport that went away is not proof this node became standalone'
			);
		});

		it('fails an explicit cluster request closed even on a key this transaction already holds', async function () {
			if (isLMDB) return this.skip();
			useSoloTransport();
			const recordId = id();
			const warmUp = await ClusterLockTest.lock(recordId, { hold: true, lease: 5000 });
			await warmUp.unlock();
			unregisterClusterLockTransport('test'); // still clustered; the transport just went away
			await assert.rejects(
				() =>
					transaction(async () => {
						await ClusterLockTest.lock(recordId, { scope: 'node', lease: 5000 });
						// The re-entrant path must not hand the node-local handle back for this request.
						await ClusterLockTest.lock(recordId, { scope: 'cluster', lease: 5000 });
					}),
				(error) => error.statusCode === 503
			);
		});

		it('fails a coalesced cluster request closed when the transport goes away while it waits', async function () {
			if (isLMDB) return this.skip();
			useSoloTransport();
			const recordId = id();
			// Held from outside, so the leader below parks on the native key and the transport can be
			// taken away at a known point instead of raced against a microtask.
			const blocker = await ClusterLockTest.lock(recordId, { hold: true, lease: 5000, scope: 'node' });
			await transaction(async () => {
				const leader = ClusterLockTest.lock(recordId, { scope: 'node', lease: 5000, timeout: 5000 });
				// Coalesces onto the leader: it re-checks its scope only after that wait resolves.
				const followed = ClusterLockTest.lock(recordId, { scope: 'cluster', lease: 5000, timeout: 5000 }).then(
					() => undefined,
					(error) => error
				);
				// Registered when the follower checked at entry, gone before it is handed the handle.
				unregisterClusterLockTransport('test');
				await blocker.unlock();
				await leader;
				const error = await followed;
				assert.ok(error, 'the explicit cluster request was handed the leader’s node-scoped handle');
				assert.strictEqual(error.statusCode, 409);
			});
		});

		it('routes a control entry through the real replication sink, not to a record', async function () {
			if (isLMDB) return this.skip();
			const { getIdOfRemoteNode } = require('#src/resources/nodeIdMapping');
			const { encodeLockControlPayload } = require('#src/resources/recordLockCoordinator');
			const { unpack } = require('../packageBindings.mts').packageBindings('msgpackr');
			const peerId = getIdOfRemoteNode('peer-sink', ClusterLockTest.auditStore);
			useSoloTransport({ homes: [NODE_NAME, 'peer-sink'] });
			// A source is how replication attaches, so this is the path applyLockControlEvent sits on:
			// the sink decodes the payload, resolves the author from the audit nodeId, and routes.
			const events = new IterableEventQueue();
			SinkLockTest.sourcedFrom(
				{ subscribe: () => events, subscribeOnThisThread: () => true },
				{
					intermediateSource: true,
				}
			);
			// Home a key here and delegate it to the peer, so the peer's release has a visible effect.
			const recordId = `sink-${id()}`;
			const coordinator = SinkLockTest.lockCoordinator;
			const granted = await coordinator.onDelegationRequest({
				key: recordId,
				requester: 'peer-sink',
				generation: 1,
				leaseMs: 5000,
			});
			assert.strictEqual(granted.granted, true, 'the peer holds a delegation from this node');
			assert.strictEqual(coordinator.stats.granted, 1);

			const releasePosition = Date.now();
			const wire = {
				type: 'lockRelease',
				key: recordId,
				requester: 'peer-sink',
				token: granted.token,
				dependencies: [],
			};
			events.send({
				type: 'lockRelease',
				table: 'SinkLockTest',
				id: null,
				value: unpack(encodeLockControlPayload(wire)),
				nodeId: peerId,
				timestamp: releasePosition,
			});
			// Clearing the grant is the observable effect of the entry being routed to the coordinator.
			await waitFor(() => coordinator.stats.granted === 0);
			assert.ok(!(await SinkLockTest.get(recordId)), 'and no record was written for it');
			const successor = await coordinator.onDelegationRequest({
				key: recordId,
				requester: NODE_NAME,
				generation: 1,
				leaseMs: 5000,
			});
			assert.deepStrictEqual(successor.dependencies, [['peer-sink', releasePosition]]);
			coordinator.applyEntry(
				{
					type: 'lockRelease',
					key: recordId,
					requester: NODE_NAME,
					token: successor.token,
					dependencies: null,
				},
				NODE_NAME,
				releasePosition + 1
			);
		});

		it('routes a replicated control entry to the coordinator and never to a record', async function () {
			if (isLMDB) return this.skip();
			const {
				decodeLockControlPayload,
				encodeLockControlPayload,
				deliverLockControlEntry,
			} = require('#src/resources/recordLockCoordinator');
			const { unpack } = require('../packageBindings.mts').packageBindings('msgpackr');
			useSoloTransport({ homes: [NODE_NAME, 'peer-1'] });
			// Through `idHomedHere`, which hashes `ringKeyFor(database, table, writeKeyId(id))` exactly as
			// Table.ts hands it to the coordinator. Hashing the raw id here picked a home under a
			// different input than the one the mutual check below actually uses, so the loop guaranteed
			// nothing and the assertion passed on luck.
			const recordId = idHomedHere([NODE_NAME, 'peer-1']);
			const coordinator = ClusterLockTest.lockCoordinator;
			assert.ok(coordinator, 'the coordinator resolved through the registry');
			// Delegations granted by earlier tests on this table are deliberately retained, so this
			// assertion is on the delta rather than the total.
			const grantedBefore = coordinator.stats.granted;
			const granted = await coordinator.onDelegationRequest({
				key: recordId,
				requester: 'peer-1',
				generation: 1,
				leaseMs: 5000,
			});
			assert.strictEqual(granted.granted, true);
			assert.strictEqual(coordinator.stats.granted, grantedBefore + 1);
			// The receive path a sender drives: encode, decode as the table decoder would, route.
			const wire = { type: 'lockRelease', key: recordId, requester: 'peer-1', token: granted.token };
			const decoded = decodeLockControlPayload(wire.type, unpack(encodeLockControlPayload(wire)));
			assert.deepStrictEqual(decoded, wire, 'the payload survives the round trip');
			deliverLockControlEntry('test', 'ClusterLockTest', decoded, 'peer-1');
			assert.ok(!(await ClusterLockTest.get(recordId)), 'no record was created');
			assert.strictEqual(coordinator.stats.granted, grantedBefore, 'the release cleared the grant');
		});

		it('grants and clears a binary record id through the real key encoder', async function () {
			if (isLMDB) return this.skip();
			const {
				decodeLockControlPayload,
				encodeLockControlPayload,
				deliverLockControlEntry,
			} = require('#src/resources/recordLockCoordinator');
			const { unpack } = require('../packageBindings.mts').packageBindings('msgpackr');
			const homes = [NODE_NAME, 'peer-1'];
			useSoloTransport({ homes });
			let recordId;
			for (let i = 0; !recordId && i < 10_000; i++) {
				const candidate = new Uint8Array([i & 0xff, i >>> 8]);
				const ringKey = ringKeyFor('test', ClusterLockTest.tableName, writeKeyId(candidate));
				if (homeFor(ringKey, homes) === getThisNodeName()) recordId = candidate;
			}
			assert.ok(recordId, 'no binary id in the first 10000 homes on this node');
			const coordinator = ClusterLockTest.lockCoordinator;
			const grantedBefore = coordinator.stats.granted;
			const granted = await coordinator.onDelegationRequest({
				key: recordId,
				requester: 'peer-1',
				generation: 1,
				leaseMs: 5000,
			});
			assert.strictEqual(granted.granted, true, 'the home granted a Bytes primary key');
			const wire = { type: 'lockRelease', key: recordId, requester: 'peer-1', token: granted.token };
			const decoded = decodeLockControlPayload(wire.type, unpack(encodeLockControlPayload(wire)));
			assert.ok(decoded, 'the release decodes at the receiver');
			// The unpack hands the receiver a `Buffer` where the sender had a `Uint8Array`. `writeKeyId`
			// is the coordinator's map key and encodes both to the same string, so the release finds the
			// grant it names; a keyId that kept object identity would miss and leak the grant.
			assert.strictEqual(writeKeyId(decoded.key), writeKeyId(recordId), 'the same stored key');
			deliverLockControlEntry('test', 'ClusterLockTest', decoded, 'peer-1');
			assert.strictEqual(coordinator.stats.granted, grantedBefore, 'the release cleared the grant');
		});

		it('applies a transport-pushed release while the transport is unregistered', async function () {
			if (isLMDB) return this.skip();
			const { deliverLockControlEntry } = require('#src/resources/recordLockCoordinator');
			const homes = [NODE_NAME, 'peer-1'];
			useSoloTransport({ homes });
			const recordId = idHomedHere(homes);
			const coordinator = ClusterLockTest.lockCoordinator;
			const grantedBefore = coordinator.stats.granted;
			const granted = await coordinator.onDelegationRequest({
				key: recordId,
				requester: 'peer-1',
				generation: 1,
				leaseMs: 5000,
			});
			assert.strictEqual(granted.granted, true);
			// A reconnect, not a standalone claim: the coordinator is deliberately kept alive and still
			// holds the grant, but the transport-gated getter now answers undefined. Applying a release is
			// bookkeeping on that grant table and must not wait for the transport to come back — the home
			// would otherwise deny every other node this key for the delegation's whole deadline.
			unregisterClusterLockTransport('test');
			assert.strictEqual(ClusterLockTest.lockCoordinator, undefined, 'the transport-gated getter is closed');

			deliverLockControlEntry(
				'test',
				'ClusterLockTest',
				{ type: 'lockRelease', key: recordId, requester: 'peer-1', token: granted.token },
				'peer-1'
			);
			assert.strictEqual(coordinator.stats.granted, grantedBefore, 'the release was dropped with the transport');
		});

		it('fails a recall it cannot route instead of reporting it as a confirmation', async function () {
			if (isLMDB) return this.skip();
			const homes = [NODE_NAME, 'peer-1'];
			// Registered by hand so the test holds the same transport object harper-pro would, and can
			// push a recall in through `onDelegationRecall` after the registration goes away.
			const transport = {
				homeMap: () => ({ generation: 1, homes, homeIncarnation: 1 }),
				grantableAfterMono: -Infinity,
				ownsCoordination: () => true,
				requestDelegation: () => Promise.reject(new Error('no peer transport')),
				recallDelegation: () => Promise.resolve(),
				establishLockFreshness: async (_database, _table, _key, dependencies) => dependencies ?? [],
			};
			registerClusterLockTransport('test', transport);
			const recordId = idHomedHere(homes);
			const warmUp = await ClusterLockTest.lock(recordId, { hold: true, lease: 5000 });
			await warmUp.unlock();
			// The reconnect window: the coordinator is deliberately kept alive with its delegations, but
			// the transport-gated getter answers undefined, so this thread cannot apply the recall.
			unregisterClusterLockTransport('test');
			assert.strictEqual(ClusterLockTest.lockCoordinator, undefined, 'the transport-gated getter is closed');

			// `recallDelegation` resolves only once the delegate has drained; the home latches
			// `recallConfirmed` on that resolution and never re-sends. Resolving here would deny the key
			// to every other node for the delegation's whole deadline.
			await assert.rejects(
				() => transport.onDelegationRecall('test', 'ClusterLockTest', { key: recordId, token: [1, 1, 1] }),
				/No record lock coordinator on this thread/
			);
		});

		it('contains a malformed control entry instead of failing the apply loop', function () {
			if (isLMDB) return this.skip();
			const recordKeyForRetiredType = 'retired-nibble-key';
			const { decodeLockControlPayload, deliverLockControlEntry } = require('#src/resources/recordLockCoordinator');
			useSoloTransport({ homes: [NODE_NAME, 'peer-1'] });
			// A key the decoder must refuse, because keyIdOf would throw encoding it.
			assert.strictEqual(decodeLockControlPayload('lockRelease', [{ not: 'a key' }, 'peer-1', 1, 1, 1]), undefined);
			// The retired Ricart–Agrawala types decode to nothing rather than to something acted on.
			assert.strictEqual(
				decodeLockControlPayload('lockRequest', [recordKeyForRetiredType, 'peer-1', 1, 1, 1]),
				undefined
			);
			assert.strictEqual(
				decodeLockControlPayload('lockGrant', [recordKeyForRetiredType, 'peer-1', 1, 1, 1]),
				undefined
			);
			// And anything that still gets through must not escape into the replicated apply loop.
			assert.doesNotThrow(() =>
				deliverLockControlEntry(
					'test',
					'ClusterLockTest',
					{ type: 'lockRelease', key: { not: 'a key' }, requester: 'peer-1', token: [1, 1, 1] },
					'peer-1'
				)
			);
		});

		it('refuses to hand a cluster lock to a caller that already holds the key node-scoped', async function () {
			if (isLMDB) return this.skip();
			useSoloTransport();
			const recordId = id();
			await assert.rejects(
				() =>
					transaction(async () => {
						await ClusterLockTest.lock(recordId, { scope: 'node', lease: 5000 });
						await ClusterLockTest.lock(recordId, { scope: 'cluster', lease: 5000 });
					}),
				(error) => error.statusCode === 409
			);
		});
	});

	describe('a table that does not replicate (harper#2716)', () => {
		/**
		 * The transport harper-pro registers for every replicated database while
		 * `replication.recordLocks` is off: `homeMap()` refuses with the 503 that names the switch.
		 */
		function useRefusingTransport() {
			const calls = { homeMap: 0 };
			const refuse = () => Promise.reject(new ClientError('cluster record locks are not enabled on this node', 503));
			registerClusterLockTransport('test', {
				homeMap() {
					calls.homeMap++;
					throw new ClientError('cluster record locks are not enabled on this node', 503);
				},
				ownsCoordination: () => true,
				requestDelegation: refuse,
				recallDelegation: refuse,
				establishLockFreshness: refuse,
			});
			return calls;
		}
		const declare = (replicate) =>
			table({
				table: 'NodeLocalLockTest',
				database: 'test',
				replicate,
				attributes: [{ name: 'id', isPrimaryKey: true }, { name: 'n' }],
			});
		function catalogReplicate() {
			for (const { key, value } of NodeLocalLockTest.dbisDB.getRange({ start: false })) {
				if (String(key).startsWith('NodeLocalLockTest/') && value?.isPrimaryKey) return value.replicate;
			}
			throw new Error('no primary catalog row for NodeLocalLockTest');
		}

		it('keeps a defaulted lock node-local under a transport that refuses cluster locks', async function () {
			if (isLMDB) return this.skip();
			const calls = useRefusingTransport();
			const before = controlEntries(NodeLocalLockTest).length;
			const record = await NodeLocalLockTest.lock(id(), { hold: true, lease: 5000 });
			assert.strictEqual(calls.homeMap, 0, 'a defaulted lock on a non-replicating table never reaches the transport');
			assert.strictEqual(controlEntries(NodeLocalLockTest).length, before);
			assert.strictEqual(await record.unlock(), true);
			await assert.rejects(
				() => ClusterLockTest.lock(id(), { hold: true, lease: 5000 }),
				(error) => error.statusCode === 503
			);
			assert.ok(calls.homeMap > 0);
		});

		it('never re-scopes an explicit cluster request, with or without a transport', async function () {
			if (isLMDB) return this.skip();
			await assert.rejects(
				() => NodeLocalLockTest.lock(id(), { hold: true, lease: 5000, scope: 'cluster' }),
				(error) => error.statusCode === 503 && error.code === 'LOCK_UNAVAILABLE'
			);
			const calls = useRefusingTransport();
			await assert.rejects(
				() => NodeLocalLockTest.lock(id(), { hold: true, lease: 5000, scope: 'cluster' }),
				(error) => error.statusCode === 503
			);
			assert.ok(calls.homeMap > 0, 'an explicit cluster request is answered by the transport, never downgraded');
		});

		it('treats the defaulted lock as node-scoped when an explicit cluster lock follows it', async function () {
			if (isLMDB) return this.skip();
			useSoloTransport();
			const recordId = id();
			await assert.rejects(
				() =>
					transaction(async () => {
						await NodeLocalLockTest.lock(recordId, { lease: 5000 });
						await NodeLocalLockTest.lock(recordId, { scope: 'cluster', lease: 5000 });
					}),
				(error) => error.statusCode === 409
			);
		});

		it('is unaffected by the cluster-required latch a departed transport leaves behind', async function () {
			if (isLMDB) return this.skip();
			useSoloTransport();
			const warmUp = await ClusterLockTest.lock(id(), { hold: true, lease: 5000 });
			await warmUp.unlock();
			unregisterClusterLockTransport('test');
			await assert.rejects(
				() => ClusterLockTest.lock(id(), { hold: true, lease: 5000 }),
				(error) => error.statusCode === 503
			);
			const record = await NodeLocalLockTest.lock(id(), { hold: true, lease: 5000 });
			assert.strictEqual(await record.unlock(), true);
		});

		it('keeps coalesced and re-entrant defaulted locks node-local', async function () {
			if (isLMDB) return this.skip();
			const calls = useRefusingTransport();
			const recordId = id();
			await transaction(async () => {
				const both = await Promise.all([
					NodeLocalLockTest.lock(recordId, { lease: 5000, timeout: 2000 }),
					NodeLocalLockTest.lock(recordId, { lease: 5000, timeout: 2000 }),
				]);
				assert.ok(both[0] && both[1]);
				assert.ok(await NodeLocalLockTest.lock(recordId, { lease: 5000 }));
			});
			assert.strictEqual(calls.homeMap, 0);
		});

		it('follows a live change of the replicate declaration', async function () {
			if (isLMDB) return this.skip();
			const calls = useRefusingTransport();
			try {
				assert.strictEqual(declare(true), NodeLocalLockTest, 'the redeclaration evolves the same class');
				assert.strictEqual(NodeLocalLockTest.replicate, true);
				await assert.rejects(
					() => NodeLocalLockTest.lock(id(), { hold: true, lease: 5000 }),
					(error) => error.statusCode === 503,
					'once it replicates, the defaulted lock is cluster-scoped and the transport refuses it'
				);
				assert.ok(calls.homeMap > 0);
			} finally {
				declare(false);
			}
			assert.strictEqual(NodeLocalLockTest.replicate, false);
			const record = await NodeLocalLockTest.lock(id(), { hold: true, lease: 5000 });
			assert.strictEqual(await record.unlock(), true);
		});

		it('re-reads the declaration after the native wait: a table that began replicating takes the cluster path', async function () {
			if (isLMDB) return this.skip();
			const calls = useRefusingTransport();
			const recordId = id();
			const blocker = await NodeLocalLockTest.lock(recordId, { hold: true, lease: 5000, scope: 'node' });
			const parked = NodeLocalLockTest.lock(recordId, { hold: true, lease: 5000, timeout: 5000 }).then(
				() => undefined,
				(error) => error
			);
			try {
				declare(true);
				assert.strictEqual(calls.homeMap, 0, 'sanity: the parked call resolved node scope at entry');
				await blocker.unlock();
				const error = await parked;
				assert.strictEqual(
					error?.statusCode,
					503,
					'acquired after the table began replicating, so the transport answers'
				);
				assert.ok(calls.homeMap > 0);
			} finally {
				declare(false);
			}
		});

		it('re-reads the declaration after the native wait: a table that stopped replicating stays node-local', async function () {
			if (isLMDB) return this.skip();
			useSoloTransport();
			const recordId = id();
			declare(true);
			try {
				const delegationsBefore = NodeLocalLockTest.lockCoordinator.stats.delegations;
				const blocker = await NodeLocalLockTest.lock(recordId, { hold: true, lease: 5000, scope: 'node' });
				const parked = NodeLocalLockTest.lock(recordId, { hold: true, lease: 5000, timeout: 5000 });
				declare(false);
				await blocker.unlock();
				const record = await parked;
				assert.strictEqual(
					NodeLocalLockTest.lockCoordinator.stats.delegations - delegationsBefore,
					0,
					'no delegation was taken: the lock acquired node-scoped'
				);
				assert.strictEqual(await record.unlock(), true);
			} finally {
				declare(false);
			}
		});

		it('fails closed when a parked call becomes cluster-scoped after the transport departed', async function () {
			if (isLMDB) return this.skip();
			useSoloTransport();
			unregisterClusterLockTransport('test');
			const recordId = id();
			const blocker = await NodeLocalLockTest.lock(recordId, { hold: true, lease: 5000, scope: 'node' });
			const parked = NodeLocalLockTest.lock(recordId, { hold: true, lease: 5000, timeout: 5000 }).then(
				() => undefined,
				(error) => error
			);
			try {
				declare(true);
				await blocker.unlock();
				const error = await parked;
				assert.strictEqual(
					error?.statusCode,
					503,
					'a fresh call rejects here, and so must one that acquired after the change'
				);
				assert.strictEqual(error.code, 'LOCK_UNAVAILABLE');
				const recovered = await NodeLocalLockTest.lock(recordId, { hold: true, lease: 5000, scope: 'node' });
				assert.strictEqual(await recovered.unlock(), true, 'the native key was given back');
			} finally {
				declare(false);
			}
		});

		it('re-resolves a coalesced follower’s defaulted scope across a true-to-false change', async function () {
			if (isLMDB) return this.skip();
			useSoloTransport();
			const recordId = id();
			declare(true);
			try {
				const blocker = await NodeLocalLockTest.lock(recordId, { hold: true, lease: 5000, scope: 'node' });
				const followed = transaction(async () => {
					const both = await Promise.all([
						NodeLocalLockTest.lock(recordId, { lease: 5000, timeout: 5000 }),
						NodeLocalLockTest.lock(recordId, { lease: 5000, timeout: 5000 }),
					]);
					assert.ok(both[0] && both[1], 'the follower asked for the same current default as the leader');
				});
				declare(false);
				await blocker.unlock();
				await followed;
			} finally {
				declare(false);
			}
		});

		it('leaves a hold granted before a false-to-true change node-scoped for its lease', async function () {
			if (isLMDB) return this.skip();
			const calls = useRefusingTransport();
			const recordId = id();
			await NodeLocalLockTest.put({ id: recordId, n: 0 });
			const held = await NodeLocalLockTest.lock(recordId, { hold: true, lease: 5000 });
			try {
				declare(true);
				held.set('n', 1);
				await held.save();
				assert.strictEqual((await NodeLocalLockTest.get(recordId)).n, 1, 'the granted hold still authorizes its write');
				await assert.rejects(
					() => NodeLocalLockTest.lock(id(), { hold: true, lease: 5000 }),
					(error) => error.statusCode === 503,
					'later calls are cluster-scoped, so this window is bounded by the hold lease, not closed by core'
				);
				assert.ok(calls.homeMap > 0);
			} finally {
				await held.unlock();
				declare(false);
			}
		});

		it('persists a redeclared replicate against the catalog row, not a stale class', async function () {
			if (isLMDB) return this.skip();
			declare(true);
			assert.strictEqual(catalogReplicate(), true);
			NodeLocalLockTest.replicate = false; // the stale class another worker's persist left behind
			declare(false);
			assert.strictEqual(catalogReplicate(), false, 'compared against the catalog row, the redeclaration is a change');
		});

		it('refreshes a stale class from the catalog when the database reloads', async function () {
			if (isLMDB) return this.skip();
			NodeLocalLockTest.replicate = true;
			resetDatabases();
			assert.strictEqual(databases.test.NodeLocalLockTest, NodeLocalLockTest, 'the reload keeps the class');
			assert.strictEqual(NodeLocalLockTest.replicate, false);
			const calls = useRefusingTransport();
			const record = await NodeLocalLockTest.lock(id(), { hold: true, lease: 5000 });
			assert.strictEqual(calls.homeMap, 0);
			assert.strictEqual(await record.unlock(), true);
		});
	});

	describe('coalescing and cleanup', () => {
		it('coalesces two concurrent cluster locks on one key instead of self-blocking', async function () {
			if (isLMDB) return this.skip();
			useSoloTransport();
			const recordId = id();
			await ClusterLockTest.put({ id: recordId, n: 0 });
			const before = controlEntries().length;
			const delegationsBefore = ClusterLockTest.lockCoordinator.stats.delegations;
			await transaction(async () => {
				const both = await Promise.all([
					ClusterLockTest.lock(recordId, { lease: 5000, timeout: 2000 }),
					ClusterLockTest.lock(recordId, { lease: 5000, timeout: 2000 }),
				]);
				assert.ok(both[0] && both[1], 'both callers get the lock');
			});
			// One delegation, not one per caller — and with this node its own home, no entry at all.
			// Delegations from earlier tests are deliberately retained, so count the delta.
			assert.strictEqual(controlEntries().slice(before).length, 0, 'no control entry per caller');
			assert.strictEqual(
				ClusterLockTest.lockCoordinator.stats.delegations - delegationsBefore,
				1,
				'one delegation, not one per caller'
			);
		});

		it('reports the leader’s failure reason rather than inventing contention for the follower', async function () {
			if (isLMDB) return this.skip();
			// A home that refuses this node fails the leader's round at once with a 503 that names why the
			// guarantee could not be established. Nobody held the key, so the follower must end on that
			// reason and not on a 423. (A withheld map is no longer immediate: it is ridden through.)
			useSoloTransport({
				homes: ['elsewhere'],
				requestDelegation: async () => ({ granted: false, reason: 'unknown-node' }),
			});
			const recordId = id();
			await transaction(async () => {
				const leader = ClusterLockTest.lock(recordId, { lease: 5000, timeout: 5000 }).then(
					() => undefined,
					(error) => error
				);
				// Coalesces onto the leader, with the smallest budget lock() accepts.
				const follower = ClusterLockTest.lock(recordId, { lease: 5000, timeout: 1 }).then(
					() => undefined,
					(error) => error
				);
				// Spend the follower's budget without yielding: the leader's rejection travels on microtasks,
				// so it settles the follower's race ahead of the deadline timer, leaving nothing to retry on.
				const spinUntil = Date.now() + 5;
				while (Date.now() < spinUntil) {
					/* hold the event loop */
				}
				const leaderError = await leader;
				assert.ok(leaderError, 'the leader’s round failed');
				assert.strictEqual(leaderError.statusCode, 503);
				assert.strictEqual(
					await follower,
					leaderError,
					'the follower answered with a fabricated 423 instead of the leader’s reason'
				);
			});
		});

		it('caps the cluster wait at what the native lease leaves (record-locks.md §4.5)', async function () {
			if (isLMDB) return this.skip();
			// A home that is still coming up is waited out — but only for as long as the native lease the
			// handle already started can still be joined; a round landing after it could only fail.
			let asked = 0;
			useSoloTransport({
				homes: ['elsewhere'],
				requestDelegation: async () => {
					asked++;
					return { granted: false, reason: 'quarantine', recovering: true, retryAfterMs: 250 };
				},
			});
			const startedAt = Date.now();
			await assert.rejects(
				() => ClusterLockTest.lock(id(), { lease: 400, timeout: 5000 }),
				(error) => error.statusCode === 503 && /restarted and cannot grant/.test(error.message)
			);
			const elapsed = Date.now() - startedAt;
			assert.ok(elapsed < 2_000, `waited ${elapsed}ms past a 400ms lease`);
			// Backed off from 250ms, so 3 to 4 asks; a timer firing a millisecond early costs one more ask at
			// the deadline. A 25ms retry loop would make 16.
			assert.ok(asked >= 1 && asked <= 8, `${asked} requests inside a 400ms lease`);
		});

		it('releases the transaction’s other locks when one of them lapses at commit', async function () {
			if (isLMDB) return this.skip();
			useSoloTransport();
			const lapsing = id();
			const surviving = id();
			await ClusterLockTest.put({ id: lapsing, n: 1 });
			await ClusterLockTest.put({ id: surviving, n: 1 });
			await assert.rejects(
				() =>
					transaction(async () => {
						const short = await ClusterLockTest.lock(lapsing, { lease: 150 });
						const long = await ClusterLockTest.lock(surviving, { lease: 60_000 });
						short.set('n', 2);
						await short.save();
						long.set('n', 2);
						await long.save();
						await delay(500);
					}),
				(error) => error.statusCode === 409
			);
			// Without the commit path's cleanup the surviving key stays locked for its full 60 s lease
			// with no owner, and this re-lock times out.
			const relocked = await ClusterLockTest.lock(surviving, { hold: true, lease: 5000, timeout: 750 });
			assert.strictEqual(await relocked.unlock(), true, 'the other lock was not stranded');
		});
	});

	describe('lease fencing beyond the timer', () => {
		it('fences a commit even when the caller unlocked after the lease had lapsed', async function () {
			if (isLMDB) return this.skip();
			useSoloTransport();
			const recordId = id();
			await ClusterLockTest.put({ id: recordId, n: 1 });
			await assert.rejects(
				() =>
					transaction(async () => {
						const record = await ClusterLockTest.lock(recordId, { lease: 150 });
						record.set('n', 2);
						await record.save();
						await delay(500);
						// Giving the lock up deliberately does not make a lapsed lease valid again: peers
						// passed their own bound long ago and the key may already belong to someone else.
						await record.unlock();
					}),
				(error) => error.statusCode === 409
			);
			assert.strictEqual((await ClusterLockTest.get(recordId)).n, 1, 'the expired write never landed');
		});

		it('exposes the coordinator on the entry the replication sink resolves', function () {
			if (isLMDB) return this.skip();
			const { databases } = require('#src/resources/databases');
			// applyLockControlEvent and the transport resolver both reach the coordinator through
			// databases[db][table], so that entry has to be the Table class the static getter lives on.
			useSoloTransport();
			const viaRegistry = databases.test?.ClusterLockTest;
			assert.strictEqual(viaRegistry, ClusterLockTest, 'the registry holds the table class itself');
			assert.ok(viaRegistry.lockCoordinator, 'and its coordinator resolves through that path');
			unregisterClusterLockTransport('test', true);
			assert.strictEqual(viaRegistry.lockCoordinator, undefined, 'and goes away with the transport');
		});

		it('picks up a node admitted after this worker cached the mapping', async function () {
			if (isLMDB) return this.skip();
			const { pack } = require('../packageBindings.mts').packageBindings('msgpackr');
			const { getNodeNameForId } = require('#src/resources/nodeIdMapping');
			// Ids are minted by whichever worker first talks to a peer, and invalidation only reaches
			// that worker. Every other one holds a map that predates the new node, so a miss has to be
			// able to re-read — trusting the cache for misses strands the new peer permanently.
			let mapping = { [NODE_NAME]: 0, 'node-b': 1 };
			const store = { getBinary: () => pack({ remoteNameToId: mapping }) };
			assert.strictEqual(getNodeNameForId(store, 1), 'node-b');
			assert.strictEqual(getNodeNameForId(store, 2), undefined, 'node-c is not in the cluster yet');
			mapping = { ...mapping, 'node-c': 2 };
			await delay(120); // past the miss-refresh window
			assert.strictEqual(getNodeNameForId(store, 2), 'node-c', 'and is resolved once it joins');
		});

		it('reads the store once per window for an id it will never resolve', async function () {
			if (isLMDB) return this.skip();
			const { pack } = require('../packageBindings.mts').packageBindings('msgpackr');
			const { getNodeNameForId } = require('#src/resources/nodeIdMapping');
			// `rebuildOnMiss` bypassed the refresh window on EVERY call, so a replayed run of control
			// entries naming an id this database never minted — a purged node, an origin relayed from
			// elsewhere — cost a store read and an unpack each, on the apply thread. One per window is
			// what the window is for; a rebuild inside it is not stale, because writing the mapping drops
			// the cache entry outright.
			let reads = 0;
			const store = {
				getBinary: () => {
					reads++;
					return pack({ remoteNameToId: { [NODE_NAME]: 0, 'node-b': 1 } });
				},
			};
			assert.strictEqual(getNodeNameForId(store, 99, true), undefined);
			const afterFirst = reads;
			assert.strictEqual(afterFirst, 1, 'the first miss did not read the mapping');
			for (let i = 0; i < 25; i++) assert.strictEqual(getNodeNameForId(store, 99, true), undefined);
			assert.strictEqual(reads, afterFirst, `a burst of unresolvable ids drove ${reads} store reads`);

			// And the window still ends, which is what keeps a node admitted after the cache was built
			// from being stranded: the next miss past it re-reads, once.
			await delay(120);
			assert.strictEqual(getNodeNameForId(store, 99, true), undefined);
			assert.strictEqual(reads, afterFirst + 1, 'the refresh window never reopened');
			// A hit never reads at all, window or not.
			assert.strictEqual(getNodeNameForId(store, 1, true), 'node-b');
			assert.strictEqual(reads, afterFirst + 1, 'a cache hit read the mapping');
		});

		it('resolves a node id to a name per database, not process-wide', function () {
			if (isLMDB) return this.skip();
			const { pack } = require('../packageBindings.mts').packageBindings('msgpackr');
			const { getNodeNameForId } = require('#src/resources/nodeIdMapping');
			// Short ids are minted per database in first-seen order, so id 1 names a different node in
			// each one. A process-global inversion would attribute an entry to the wrong node.
			const storeFor = (mapping) => ({ getBinary: () => pack({ remoteNameToId: mapping }) });
			const alpha = storeFor({ [NODE_NAME]: 0, 'node-b': 1 });
			const beta = storeFor({ [NODE_NAME]: 0, 'node-c': 1 });
			assert.strictEqual(getNodeNameForId(alpha, 1), 'node-b');
			assert.strictEqual(getNodeNameForId(beta, 1), 'node-c');
			assert.strictEqual(getNodeNameForId(alpha, 1), 'node-b', 'and the first store is still itself');
		});
	});

	describe('exclusion from record-activity surfaces', () => {
		it('never delivers control entries to subscribers', async function () {
			if (isLMDB) return this.skip();
			useSoloTransport();
			const recordId = id();
			await ClusterLockTest.put({ id: recordId, n: 1 });
			const subscription = await ClusterLockTest.subscribe({ omitCurrent: true });
			const received = [];
			(async () => {
				for await (const event of subscription) received.push(event.type);
			})();

			const record = await ClusterLockTest.lock(recordId, { hold: true, lease: 5000 });
			await record.unlock();
			await writeLockBarrier('test', 'ClusterLockTest', 8);
			await ClusterLockTest.put({ id: recordId, n: 2 });
			// Wait for the ordinary write to arrive; anything the lock produced would have arrived first.
			const deadline = Date.now() + 5000;
			while (!received.includes('put') && Date.now() < deadline) await delay(20);
			subscription.close?.();
			assert.ok(received.includes('put'), 'the ordinary write is delivered');
			assert.deepStrictEqual(received.filter(isLockControlType), [], 'and no lock control entry reaches a subscriber');
		});

		it('excludes control entries from getHistory', async function () {
			if (isLMDB) return this.skip();
			useSoloTransport();
			const recordId = id();
			await ClusterLockTest.put({ id: recordId, n: 1 });
			const record = await ClusterLockTest.lock(recordId, { hold: true, lease: 5000 });
			await record.unlock();
			await writeLockBarrier('test', 'ClusterLockTest', 9);
			assert.ok(
				controlEntries().some((entry) => entry.type === 'lockBarrier'),
				'the entries are in the log'
			);
			const types = [];
			for await (const entry of ClusterLockTest.getHistory()) types.push(entry.type);
			assert.deepStrictEqual(types.filter(isLockControlType), [], 'but getHistory reports none of them');
		});
	});

	describe('lease fencing', () => {
		it('rejects a commit submitted after the lease elapsed, even though the write was already staged', async function () {
			if (isLMDB) return this.skip();
			useSoloTransport();
			const recordId = id();
			await ClusterLockTest.put({ id: recordId, n: 1 });
			await assert.rejects(
				() =>
					transaction(async () => {
						const record = await ClusterLockTest.lock(recordId, { lease: 150 });
						record.n = 99;
						await record.save();
						// The commit is what submits; by the time it runs, every participant has written
						// this hold off.
						await delay(500);
					}),
				(error) => error.statusCode === 409
			);
			assert.strictEqual((await ClusterLockTest.get(recordId)).n, 1, 'the expired write never landed');
		});
	});

	describe('stamping above the admitted state (harper#2540)', () => {
		// Inside storage.maxLockClockSkew, so the stamp is a claim on the process-wide ratchet; the suite
		// waits for the clock to pass what it claimed.
		after(async () => {
			if (isLMDB) return;
			const rootStore = ClusterLockTest.primaryStore.rootStore;
			await waitFor(
				() => rootStore.getMonotonicTimestamp() > readLocalIssuanceCeiling(ClusterLockTest.auditStore),
				30_000
			);
		});

		it('stamps a holder write above a future-stamped stored version', async function () {
			if (isLMDB) return this.skip();
			useSoloTransport();
			const recordId = id();
			const predecessorTimestamp = Date.now() + 1_000;
			await applyFromPeer(recordId, predecessorTimestamp);
			await transaction(async () => {
				const record = await ClusterLockTest.lock(recordId);
				assert.strictEqual(record.n, 10);
				record.n = 11;
				await record.save();
			});
			const after = ClusterLockTest.primaryStore.getEntry(recordId);
			assert.strictEqual(after.value.n, 11);
			assert.ok(after.version > predecessorTimestamp);
		});

		it('rejects an over-cap dependency floor and releases the cluster admission', async function () {
			if (isLMDB) return this.skip();
			const homes = [NODE_NAME, 'peer-ahead'];
			useSoloTransport({ homes });
			const recordId = idHomedHere(homes);
			await ClusterLockTest.put({ id: recordId, n: 10 });
			const coordinator = ClusterLockTest.lockCoordinator;
			const granted = await coordinator.onDelegationRequest({
				key: recordId,
				requester: 'peer-ahead',
				generation: 1,
				leaseMs: 5000,
			});
			assert.strictEqual(granted.granted, true);
			const releasePosition = Date.now() + 60_000;
			coordinator.applyEntry(
				{ type: 'lockRelease', key: recordId, requester: 'peer-ahead', token: granted.token, dependencies: [] },
				'peer-ahead',
				releasePosition
			);
			const admissionsBefore = coordinator.stats.admitted;
			await assert.rejects(
				ClusterLockTest.lock(recordId, { lease: 5000 }),
				(error) => error.name === 'LockUnavailableError' && error.statusCode === 503
			);
			await waitFor(() => coordinator.stats.admitted === admissionsBefore, {
				timeout: 1000,
				message: 'cluster admission released',
			});
			const key = lockAttemptKey(ClusterLockTest.tableId, recordId);
			assert.strictEqual(
				ClusterLockTest.primaryStore.tryLock(key, () => {}),
				true,
				'failed admission returned native key'
			);
			ClusterLockTest.primaryStore.unlock(key);
		});

		it('stamps a holder write above a predecessor release position ahead of its clock', async function () {
			if (isLMDB) return this.skip();
			const homes = [NODE_NAME, 'peer-ahead'];
			useSoloTransport({ homes });
			const recordId = idHomedHere(homes);
			await ClusterLockTest.put({ id: recordId, n: 10 });
			const coordinator = ClusterLockTest.lockCoordinator;
			const granted = await coordinator.onDelegationRequest({
				key: recordId,
				requester: 'peer-ahead',
				generation: 1,
				leaseMs: 5000,
			});
			assert.strictEqual(granted.granted, true);
			const releasePosition = ClusterLockTest.primaryStore.getMonotonicTimestamp() + 2_000;
			coordinator.applyEntry(
				{ type: 'lockRelease', key: recordId, requester: 'peer-ahead', token: granted.token, dependencies: [] },
				'peer-ahead',
				releasePosition
			);
			const context = {};
			const record = await ClusterLockTest.lock(recordId, { hold: true, lease: 500 }, context);
			const handle = [...context.transaction.recordLocks.values()][0].values().next().value;
			assert.ok(handle.expiresAt < releasePosition, 'the floor does not stretch the lease');
			record.n = 12;
			await record.save();
			await record.unlock();
			const after = ClusterLockTest.primaryStore.getEntry(recordId);
			assert.strictEqual(after.value.n, 12);
			assert.ok(after.version > releasePosition, 'stamped above the release position');
		});

		it('stamps a holder write above a recovery barrier position ahead of its clock', async function () {
			if (isLMDB) return this.skip();
			// A coordinator retired without a successor leaves a replacement that trusts no key's history, so
			// its first grant names the recovery barrier.
			useSoloTransport();
			const warmUp = await ClusterLockTest.lock(id(), { hold: true, lease: 5000 });
			await warmUp.unlock();
			unregisterClusterLockTransport('test', true);
			assert.strictEqual(ClusterLockTest.lockCoordinator, undefined);
			const recordId = id();
			await ClusterLockTest.put({ id: recordId, n: 10 });
			const barrierPosition = Date.now() + 1_000;
			let requirement;
			useSoloTransport({
				establishLockFreshness: async (_database, _table, _key, dependencies) => {
					requirement = dependencies;
					return [[getThisNodeName(), barrierPosition]];
				},
			});
			await transaction(async () => {
				const record = await ClusterLockTest.lock(recordId);
				record.n = 13;
				await record.save();
			});
			assert.strictEqual(requirement, null, 'the admission waited on the recovery barrier');
			const after = ClusterLockTest.primaryStore.getEntry(recordId);
			assert.strictEqual(after.value.n, 13);
			assert.ok(after.version > barrierPosition, 'stamped above the barrier position');
		});
	});

	// harper#4080: the leader's second decision point, after its cluster round
	describe('a cluster round that completes during a mid-scope commit', () => {
		let BlobInTest;
		before(function () {
			BlobInTest = table({
				table: 'ClusterLockBlobTest',
				database: 'test',
				attributes: [
					{ name: 'id', isPrimaryKey: true },
					{ name: 'blob', type: 'Blob' },
				],
			});
		});

		it('gives the grant back, then acquires once the commit settles', async function () {
			if (isLMDB) return this.skip();
			this.timeout(15000);
			// A coordinator retired without a successor makes the next one's first grant wait on a freshness
			// barrier, which this test holds open.
			useSoloTransport();
			const warmUp = await ClusterLockTest.lock(id(), { hold: true, lease: 5000 });
			await warmUp.unlock();
			unregisterClusterLockTransport('test', true);
			assert.strictEqual(ClusterLockTest.lockCoordinator, undefined, 'retires the coordinator');
			const recordId = id();
			await ClusterLockTest.put({ id: recordId, n: 1 });
			let openBarrier;
			const barrier = new Promise((resolve) => (openBarrier = resolve));
			let barriers = 0;
			useSoloTransport({
				establishLockFreshness: async (_database, _table, _key, dependencies) => {
					if (++barriers === 1) await barrier;
					return dependencies ?? [];
				},
			});
			const slow = new PassThrough();
			try {
				const ctx = {};
				await transaction(ctx, async (txn) => {
					await ClusterLockTest.put({ id: `${recordId}-head`, n: 1 }, ctx);
					const waiting = ClusterLockTest.lock(recordId, { timeout: 10000 }, ctx).then(
						(value) => ({ value }),
						(error) => ({ error })
					);
					await waitFor(() => barriers === 1, { message: 'the cluster round should park in its freshness barrier' });
					await BlobInTest.put({ id: `${recordId}-blob`, blob: createBlob(slow) }, ctx);
					const committing = txn.commit();
					slow.write(Buffer.alloc(16384, 'a'));
					await waitFor(() => txn.committing, { message: 'the head blob save should park the mid-scope commit' });
					openBarrier();
					await waitFor(() => (txn.commitSettleWaiters?.length ?? 0) > 0, {
						message: 'the leader should give the grant back and wait out the commit',
					});
					slow.end(Buffer.alloc(16384, 'b'));
					await committing;
					const locked = await waiting;
					assert.ifError(locked.error);
					const handle = ClusterLockTest._txnForContext(ctx).recordLockFor(
						ClusterLockTest.primaryStore,
						writeKeyId(recordId)
					);
					assert.ok(handle && !handle.isExpired(), 'the lock is live for the rest of the scope');
					locked.value.set('n', 2);
				});
				assert.strictEqual((await ClusterLockTest.get(recordId)).n, 2);
			} finally {
				openBarrier();
				if (!slow.writableEnded) slow.end();
			}
		});
	});
});
