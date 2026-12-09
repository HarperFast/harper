// The RocksDB retention pass re-arms by what it left behind: a purge reads each segment an earlier process wrote,
// within a time budget, so after a restart one pass removes only part of a backlog (audit-retention.md).
const assert = require('node:assert');
const { fork } = require('node:child_process');
const { mkdtempSync, readdirSync, rmSync, utimesSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const {
	openAuditStore,
	setAuditRetention,
	auditRetention: configuredAuditRetention,
} = require('#src/resources/auditStore');
const { removeStorageReclamation } = require('#src/server/storageReclamation');
const { setMainIsWorker } = require('#src/server/threads/manageThreads');
const { RocksDatabase } = require('../rocksdbBindings.mts').rocksdbBindings();

const HOUR_MS = 3_600_000;
const SHORT_DELAY = 10_000;
// a tenth of the retention, which is what the loop holds when nothing is behind
const CADENCE = HOUR_MS / 10;

/**
 * A store whose logs hold flushed segments last written two hours ago, by a handle that has since closed: the
 * reopened store learns their ages from disk and has not read them. Each entry fills its own segment.
 */
async function storeWithAgedSegments(logs) {
	const scratch = mkdtempSync(join(tmpdir(), 'harper-audit-catch-up-'));
	const writer = new RocksDatabase(scratch, { transactionLogMaxSize: 128 }).open();
	try {
		for (const [name, count] of Object.entries(logs)) {
			const log = writer.useLog(name);
			for (let sequence = 0; sequence < count; sequence++) {
				await writer.transaction(async (transaction) => {
					const value = Buffer.alloc(256, sequence);
					log.addEntry(value, transaction.id);
					writer.putSync(`${name}-${sequence}`, value, { transaction });
				});
			}
		}
		writer.flushSync();
	} finally {
		writer.close();
	}
	const agedAt = (Date.now() - 2 * HOUR_MS) / 1000;
	for (const name of Object.keys(logs))
		for (const file of segmentsOf(scratch, name)) utimesSync(join(logDirectory(scratch, name), file), agedAt, agedAt);
	return scratch;
}

function logDirectory(scratch, name) {
	return join(scratch, 'transaction_logs', name);
}

function segmentsOf(scratch, name) {
	return readdirSync(logDirectory(scratch, name)).filter((file) => file.endsWith('.txnlog'));
}

describe('RocksDB audit cleanup catches up on a backlog', function () {
	const scratches = [];
	const opened = [];

	before(function () {
		setMainIsWorker(true);
	});
	afterEach(async function () {
		setAuditRetention(60_000, 10_000);
		for (const { store, rootStore, scratch } of opened.splice(0)) {
			await store.stopAuditCleanup();
			removeStorageReclamation(scratch);
			if (rootStore.status !== 'closed') rootStore.close();
		}
		for (const scratch of scratches.splice(0)) rmSync(scratch, { recursive: true, force: true });
	});
	after(function () {
		setAuditRetention(configuredAuditRetention, 10_000);
	});

	/** Opens the aged store with `purgeLogs` replaced by `purge`, and returns a function that runs one pass. */
	async function agedStore(logs, purge, shortDelay = SHORT_DELAY) {
		const scratch = await storeWithAgedSegments(logs);
		scratches.push(scratch);
		const rootStore = new RocksDatabase(scratch, { transactionLogMaxSize: 128 }).open();
		for (const name of Object.keys(logs))
			assert.ok(
				rootStore.useLog(name).getStats().purge.oldestFileAgeMs > HOUR_MS,
				'precondition: the reopened store reports the aged segments'
			);
		const realPurgeLogs = rootStore.purgeLogs;
		rootStore.purgeLogs = function (options) {
			return purge.call(this, options, (purgeOptions) => realPurgeLogs.call(this, purgeOptions));
		};
		setAuditRetention(HOUR_MS, shortDelay);
		const store = openAuditStore(rootStore);
		opened.push({ store, rootStore, scratch });
		// an explicit delay only brings the pass forward: the pass then chooses the delay of the one after it
		const pass = async () => {
			await store.scheduleAuditCleanup(1);
			return store.auditCleanupDelay;
		};
		return { scratch, rootStore, store, pass };
	}

	it('runs the next pass soon while passes purge from a log that is still behind, and backs off while they do not', async function () {
		let outcome = 'progress';
		const { pass, scratch } = await agedStore({ behind: 3 }, () => {
			if (outcome === 'throw') throw new Error('purge failed');
			// reported as removed but left on disk, as a pass the scan budget cut short leaves the rest
			return outcome === 'progress' ? [join(logDirectory(scratch, 'behind'), '1.txnlog')] : [];
		});
		assert.strictEqual(await pass(), SHORT_DELAY);
		assert.strictEqual(await pass(), SHORT_DELAY, 'progress holds the short delay');

		outcome = 'empty';
		const stalled = [];
		for (let i = 0; i < 8; i++) stalled.push(await pass());
		assert.deepStrictEqual(
			stalled,
			[10_000, 20_000, 40_000, 80_000, 160_000, 320_000, CADENCE, CADENCE],
			'empty passes double from the short delay and stop at the retention cadence'
		);

		outcome = 'progress';
		assert.strictEqual(await pass(), SHORT_DELAY, 'progress ends the backoff');
		outcome = 'throw';
		assert.deepStrictEqual([await pass(), await pass()], [10_000, 20_000], 'a failed pass counts as an empty one');
	});

	it('does not count a purge from a log that is no longer behind as progress', async function () {
		const { pass, scratch } = await agedStore({ behind: 2, healthy: 2 }, (options, purge) => {
			// only the healthy log's files go: the other log keeps every aged segment
			return purge({ ...options, name: 'healthy' });
		});
		const first = await pass();
		assert.deepStrictEqual(segmentsOf(scratch, 'healthy'), [], 'precondition: the healthy log was purged');
		assert.strictEqual(segmentsOf(scratch, 'behind').length, 2);
		assert.deepStrictEqual([first, await pass(), await pass()], [10_000, 20_000, 40_000]);
	});

	it('returns to the retention cadence once no aged segment is left', async function () {
		let purged;
		const { pass, scratch } = await agedStore({ behind: 3 }, (options, purge) => (purged = purge(options)));
		assert.strictEqual(await pass(), CADENCE);
		assert.strictEqual(purged.length, 3, 'precondition: the pass removed the backlog');
		assert.deepStrictEqual(segmentsOf(scratch, 'behind'), []);
	});

	it('keeps the retention cadence, and its backoff, when the log ages cannot be read', async function () {
		let purged = [];
		let failAgeRead = false;
		let afterPurge = false;
		const { pass, rootStore, scratch } = await agedStore({ behind: 2 }, () => {
			afterPurge = true;
			return purged;
		});
		const listLogs = rootStore.listLogs;
		// the first listing after the purge is the pass's own look at what is left
		rootStore.listLogs = function () {
			const failing = afterPurge && failAgeRead;
			afterPurge = false;
			if (failing) throw new Error('stats unavailable');
			return listLogs.call(this);
		};
		assert.deepStrictEqual([await pass(), await pass()], [10_000, 20_000]);

		failAgeRead = true;
		assert.strictEqual(await pass(), CADENCE, 'an unknown backlog is not retried early');
		purged = [join(logDirectory(scratch, 'behind'), '1.txnlog')];
		assert.strictEqual(await pass(), SHORT_DELAY, 'unless the pass did purge');

		failAgeRead = false;
		purged = [];
		assert.strictEqual(await pass(), 40_000, 'the unreadable passes left the backoff where it was');
	});

	it('spaces catch-up passes by the time passes block the thread, across stores', async function () {
		const blockFor = 100;
		const slow = await agedStore(
			{ behind: 2 },
			() => {
				const until = performance.now() + blockFor;
				while (performance.now() < until);
				return [join(logDirectory(slow.scratch, 'behind'), '1.txnlog')];
			},
			10
		);
		const quick = await agedStore({ behind: 2 }, () => [join(logDirectory(quick.scratch, 'behind'), '1.txnlog')], 10);
		const afterSlowPass = await slow.pass();
		assert.ok(afterSlowPass >= 4 * blockFor, `a pass that blocked ${blockFor}ms re-armed after ${afterSlowPass}ms`);
		assert.ok(afterSlowPass <= CADENCE);
		const afterQuickPass = await quick.pass();
		assert.ok(afterQuickPass > blockFor, `another store's pass re-armed ${afterQuickPass}ms after the slow one`);
	});

	describe('against the native scan budget', function () {
		const AGED_SEGMENTS = 300;
		let children = [];

		afterEach(async function () {
			for (const { child, exited } of children.splice(0)) {
				if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
				await exited;
			}
		});

		function runChild(scanBudget, options) {
			const child = fork(join(__dirname, 'fixtures', 'auditCleanupCatchUp.cjs'), [JSON.stringify(options)], {
				stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
				env: { ...process.env, ROCKSDB_JS_PURGE_SCAN_MS: String(scanBudget) },
			});
			const exited = new Promise((resolve) => child.once('exit', resolve));
			children.push({ child, exited });
			let stderr = '';
			child.stderr.on('data', (chunk) => (stderr = (stderr + chunk).slice(-8192)));
			return new Promise((resolve, reject) => {
				const timer = setTimeout(() => reject(new Error(`child timed out: ${stderr}`)), 150_000);
				child.once('message', (message) => {
					clearTimeout(timer);
					if (message.type === 'error') reject(new Error(message.message));
					else resolve(message.result);
				});
				child.once('exit', (code, signal) => {
					clearTimeout(timer);
					reject(new Error(`child exited ${code}/${signal}: ${stderr}`));
				});
			});
		}

		it('drains many cold segments through its own re-arms, far inside one retention cadence', async function () {
			this.timeout(300_000);
			const scratch = await storeWithAgedSegments({ backlog: AGED_SEGMENTS });
			scratches.push(scratch);
			const aged = segmentsOf(scratch, 'backlog');
			assert.strictEqual(aged.length, AGED_SEGMENTS);
			const agedLeft = () => segmentsOf(scratch, 'backlog').filter((segment) => aged.includes(segment));

			// The budget also pays for the stat of every candidate ahead of the first read, so which budget lets a
			// pass purge depends on the machine. Each run is a restart: it stops once several passes in a row purge
			// nothing (the stalled case, tested below), and the next takes the rest with twice the budget.
			const runs = [];
			for (let scanBudget = 1; scanBudget <= 128 && agedLeft().length > 0; scanBudget *= 2) {
				runs.push(
					await runChild(scanBudget, {
						dir: scratch,
						log: 'backlog',
						retention: HOUR_MS,
						shortDelay: 5,
						agedSegments: agedLeft().length,
						giveUpAfterEmptyPasses: 3,
					})
				);
			}
			assert.deepStrictEqual(agedLeft(), [], 'every aged segment was purged');

			const purging = runs.flatMap((run) => run.calls).filter((call) => call.purged > 0);
			assert.ok(
				purging.length > 1,
				`precondition: no one pass could purge the backlog (passes purged ${purging.map((call) => call.purged)})`
			);
			for (const run of runs) {
				run.calls.forEach((call, index) => {
					if (index > 0 && run.calls[index - 1].purged > 0)
						assert.ok(
							call.scheduledAfter < CADENCE / 10,
							`a pass that purged was followed ${call.scheduledAfter}ms later, not at the cadence`
						);
				});
			}
			const last = runs.at(-1);
			assert.ok(last.segments.length > 0, 'the segments written after the restarts are kept');
			assert.ok(last.elapsed < CADENCE / 4, `the last run drained its share in ${Math.round(last.elapsed)}ms`);
			assert.strictEqual(last.finalDelay, CADENCE, 'the loop is back at the retention cadence');
			assert.strictEqual(last.passesAfterSettling, 0, 'and no longer runs at the short delay');
		});

		it('backs off while the budget lets no pass purge, never re-arming sooner than the short delay', async function () {
			this.timeout(120_000);
			const scratch = await storeWithAgedSegments({ backlog: 4 });
			scratches.push(scratch);
			const aged = segmentsOf(scratch, 'backlog');

			const shortDelay = 20;
			const cadence = 320;
			const result = await runChild(0, {
				dir: scratch,
				log: 'backlog',
				retention: cadence * 10,
				shortDelay,
				passes: 8,
			});

			assert.ok(
				result.calls.every((call) => call.purged === 0),
				'precondition: a zero scan budget purges nothing'
			);
			assert.deepStrictEqual(
				result.segments.filter((segment) => aged.includes(segment)),
				aged
			);
			const expected = [20, 40, 80, 160, 320, 320, 320];
			const gaps = result.calls.slice(1).map((call, index) => call.at - result.calls[index].at);
			result.calls.slice(1).forEach((call, index) => {
				assert.ok(
					call.scheduledAfter >= expected[index] && call.scheduledAfter <= cadence,
					`pass ${index + 2} was scheduled ${call.scheduledAfter}ms out, expected ${expected[index]}ms: ${JSON.stringify(result.calls)}`
				);
				// a timer can fire a millisecond early
				assert.ok(gaps[index] >= expected[index] - 2, `pass ${index + 2} ran ${gaps[index]}ms after the one before`);
			});
		});
	});
});
