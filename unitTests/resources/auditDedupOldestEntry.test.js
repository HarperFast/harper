// A remembered first entry that outlived a purge can sit above the log's real one and skip the lookup that
// recognizes a re-delivery (harper-pro#1306).
require('../testUtils');
const assert = require('node:assert');
const { join } = require('node:path');
const { Worker } = require('node:worker_threads');
const { setTimeout: delay } = require('node:timers/promises');
const { setupTestDBPath } = require('../testUtils');
const { table } = require('#src/resources/databases');
const { setMainIsWorker } = require('#src/server/threads/manageThreads');
const { transaction } = require('#src/resources/transaction');
const { getIdOfRemoteNode } = require('#src/resources/nodeIdMapping');
const { getAuditFloor } = require('#src/resources/auditStore');
const env = require('#src/utility/environment/environmentManager');
const { RocksDatabase } = require('../rocksdbBindings.mts').rocksdbBindings();

const isLMDB = process.env.HARPER_STORAGE_ENGINE === 'lmdb';
const DATABASE = 'dedupOldestEntry';
// larger than a segment, so every applied transaction fills one and the next starts a new one
const PADDING = 'x'.repeat(200);

describe('Remembered oldest entry of an origin log (out-of-order dedup guard)', () => {
	let Probed, auditStore, rootStore;
	let originCount = 0;
	// origin log keys, all below the audit floor this database is stamped with when it opens
	let lastLogKey = Date.now() - 3_600_000;
	const nextLogKey = () => (lastLogKey += 1000);

	function origin() {
		// a mapped node name: an id without one is this node's own, and its writes go to the local log
		return getIdOfRemoteNode(`dedup-oldest-entry-origin-${++originCount}`, auditStore);
	}

	function apply(nodeId, logKey, id, record, { type = 'put', version = logKey } = {}) {
		const context = { source: {}, sourceApply: true, timestamp: logKey };
		return transaction(context, async () => {
			const resource = await Probed.getResource(id, context);
			resource._writeUpdate(id, { ...record, padding: PADDING }, type === 'put', {
				isNotification: true,
				nodeId,
				version,
			});
		});
	}

	const firstKeyOf = (nodeId) => {
		for (const entry of auditStore.getRange({ start: 1, log: nodeId })) return entry.txnLogKey;
	};
	const segmentsOf = (nodeId) => auditStore.logById(nodeId).getStats().fileCount;

	async function probesOf(nodeId, action) {
		const getRange = auditStore.getRange;
		let probes = 0;
		auditStore.getRange = function (options) {
			if (options?.start === 1 && options.log === nodeId) probes++;
			return getRange.apply(this, arguments);
		};
		try {
			await action();
		} finally {
			auditStore.getRange = getRange;
		}
		return probes;
	}

	// as the retention pass does
	async function purgeOnAnotherThread(before) {
		const { purged, removals } = await new Promise((resolve, reject) => {
			const worker = new Worker(join(__dirname, 'auditDedupOldestEntry-thread.js'), {
				workerData: { purgePath: rootStore.path, before },
			});
			let result;
			worker.once('message', (message) => (result = message));
			worker.once('error', reject);
			worker.once('exit', () => (result ? resolve(result) : reject(new Error('The purge worker reported nothing'))));
		});
		assert.ok(purged.length > 0, 'premise: the purge removed segments');
		// the count covers every log in the process, so another removal may land in the same window
		assert.ok(removals >= purged.length, 'premise: the purge itself moved the removal count');
		return purged;
	}

	/** A point in time that every segment written so far precedes and every later one follows. */
	async function cutoff() {
		rootStore.flushSync();
		await delay(20);
		const before = Date.now();
		await delay(20);
		return before;
	}

	before(function () {
		if (isLMDB) return;
		setupTestDBPath();
		setMainIsWorker(true);
		// Harper has no setting for the segment size; the first open of a path decides it for the process
		const smallSegments = new RocksDatabase(join(env.get('storage_path'), DATABASE), {
			transactionLogMaxSize: 128,
		}).open();
		Probed = table({
			table: 'Probed',
			database: DATABASE,
			attributes: [{ name: 'id', isPrimaryKey: true }, { name: 'name' }, { name: 'other' }, { name: 'padding' }],
			audit: true,
		});
		smallSegments.close();
		rootStore = Probed.primaryStore.rootStore;
		auditStore = rootStore.auditStore;
	});

	it('probes an origin log of many segments once across many out-of-order replicated writes', async function () {
		if (isLMDB) return this.skip();
		const lagging = origin();
		const current = origin();
		const id = 'many-writes';
		// at or above the audit floor, so each write is merged, not dropped as older than retention
		let recentKey = Math.max(Date.now(), getAuditFloor(auditStore));
		const nextRecentKey = () => ++recentKey;
		for (let i = 0; i < 300; i++) await apply(lagging, nextRecentKey(), `filler-${i}`, { id: `filler-${i}` });
		assert.ok(segmentsOf(lagging) >= 300, `premise: the origin log has many segments, got ${segmentsOf(lagging)}`);
		await apply(current, nextRecentKey(), id, { id, name: 'base' });
		const laggingVersions = Array.from({ length: 40 }, nextRecentKey);
		await apply(current, nextRecentKey(), id, { name: 'newest' }, { type: 'patch' });

		const log = auditStore.logById(lagging);
		const removalsBefore = log._segmentRemovals();
		const probes = await probesOf(lagging, async () => {
			for (const version of laggingVersions)
				await apply(lagging, nextRecentKey(), id, { other: version }, { type: 'patch', version });
		});
		// a segment removed anywhere in this process meanwhile is the one thing that may add a probe
		const removals = log._segmentRemovals() - removalsBefore;
		assert.ok(probes >= 1, 'premise: these writes reach the guard');
		assert.ok(probes <= 1 + removals, `${laggingVersions.length} writes probed the log ${probes} times`);
		const record = await Probed.get(id);
		assert.equal(record.name, 'newest');
		assert.equal(record.other, laggingVersions.at(-1), 'premise: the out-of-order writes were merged');
	});

	it('does not remember an empty log, so its first entry is seen at once', async function () {
		if (isLMDB) return this.skip();
		const peer = origin();
		assert.equal(auditStore.oldestEntryKey(peer), undefined, 'a named origin with no log yet');
		const firstKey = nextLogKey();
		await apply(peer, firstKey, 'first-of-origin', { id: 'first-of-origin' });
		assert.equal(auditStore.oldestEntryKey(peer), firstKey);
		await apply(peer, firstKey - 500, 'late-relayed', { id: 'late-relayed' });
		assert.equal(auditStore.oldestEntryKey(peer), firstKey, 'a lower key appended later does not start the log');
		assert.equal(await probesOf(peer, () => auditStore.oldestEntryKey(peer)), 0);

		rootStore.flushSync();
		await purgeOnAnotherThread(Date.now() + 60_000);
		assert.equal(segmentsOf(peer), 0, 'premise: the purge emptied the log');
		for (let i = 0; i < 2; i++) {
			let oldest;
			const probes = await probesOf(peer, () => (oldest = auditStore.oldestEntryKey(peer)));
			assert.equal(oldest, undefined);
			assert.equal(probes, 1, 'an empty log is read on every call');
		}
		const lowerKey = firstKey - 1000;
		await apply(peer, lowerKey, 'first-after-purge', { id: 'first-after-purge' });
		assert.equal(auditStore.oldestEntryKey(peer), lowerKey);
	});

	it('reads the first entry again once a purge on another thread has raised it', async function () {
		if (isLMDB) return this.skip();
		const peer = origin();
		const purgedKey = nextLogKey();
		await apply(peer, purgedKey, 'raised-purged', { id: 'raised-purged' });
		await apply(peer, nextLogKey(), 'raised-purged-too', { id: 'raised-purged-too' });
		assert.equal(auditStore.oldestEntryKey(peer), purgedKey);
		const before = await cutoff();
		const survivingKey = nextLogKey();
		await apply(peer, survivingKey, 'raised-surviving', { id: 'raised-surviving' });
		assert.equal(auditStore.oldestEntryKey(peer), purgedKey, 'premise: an append leaves the first entry alone');

		const purged = await purgeOnAnotherThread(before);
		assert.ok(purged.length >= 2, `premise: the purge removed segments, got ${purged.length}`);
		assert.equal(firstKeyOf(peer), survivingKey, 'premise: the log now starts at the surviving entry');
		assert.equal(auditStore.oldestEntryKey(peer), survivingKey);
	});

	it('recognizes a re-delivery below the audit floor after a purge lowered the first entry', async function () {
		if (isLMDB) return this.skip();
		const peer = origin();
		const lateOrigin = origin();
		const id = 'late-patch';
		const [lowKey, lateKey, highKey] = [nextLogKey(), nextLogKey(), nextLogKey()];
		const floor = getAuditFloor(auditStore);
		assert.ok(Number.isFinite(floor) && lateKey < floor, 'premise: the late key is below a known audit floor');
		// record versions at or above the floor, so the walk runs and ends in the keyed duplicate lookup
		const [baseVersion, lateVersion, newerVersion] = [floor + 1, floor + 2, floor + 3];

		await apply(lateOrigin, highKey, 'late-origin-high', { id: 'late-origin-high' });
		await apply(lateOrigin, nextLogKey(), 'late-origin-higher', { id: 'late-origin-higher' });
		const before = await cutoff();
		await apply(lateOrigin, lowKey, 'late-origin-low', { id: 'late-origin-low' });
		await apply(peer, nextLogKey(), id, { id, name: 'base', other: 0 }, { version: baseVersion });
		await apply(peer, nextLogKey(), id, { name: 'newer' }, { type: 'patch', version: newerVersion });
		const deliverLatePatch = () =>
			apply(lateOrigin, lateKey, id, { name: 'late' }, { type: 'patch', version: lateVersion });
		const lateEntries = () => {
			const entries = [];
			for (const entry of auditStore.getRange({ start: 1, log: lateOrigin })) {
				if (entry.txnLogKey === lateKey && entry.recordId === id) entries.push(entry);
			}
			return entries;
		};
		await deliverLatePatch();
		assert.equal(lateEntries().length, 1, 'premise: the first delivery logs the superseded patch');
		assert.equal(auditStore.oldestEntryKey(lateOrigin), highKey, 'premise: the guard read the log before the purge');

		await purgeOnAnotherThread(before);
		assert.equal(firstKeyOf(lateOrigin), lowKey, 'premise: the purge left the log starting below the late key');
		assert.equal(lateEntries().length, 1, 'premise: the late patch survived the purge');
		for (let i = 0; i < 3; i++) await deliverLatePatch();
		assert.equal(lateEntries().length, 1, 'a re-delivery was logged again');
		assert.equal((await Probed.get(id)).name, 'newer');
	});
});
