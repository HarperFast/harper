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
const { setTimeout: delay } = require('node:timers/promises');
const { waitFor } = require('../waitFor');

const HOUR_MS = 3_600_000;
const SHORT_DELAY = 10_000;
const CADENCE = HOUR_MS / 10;

/**
 * A store whose logs hold flushed segments last written `hoursAgo`, by a handle that has since closed: the
 * reopened store learns their ages from disk and has not read them. Each entry fills its own segment, and
 * `hoursAgo` can give a segment's age by its position in the log.
 */
async function storeWithAgedSegments(logs, hoursAgo = () => 2) {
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
	for (const name of Object.keys(logs)) {
		segmentsOf(scratch, name).forEach((file, position) => {
			const agedAt = (Date.now() - hoursAgo(position) * HOUR_MS) / 1000;
			utimesSync(join(logDirectory(scratch, name), file), agedAt, agedAt);
		});
	}
	return scratch;
}

function logDirectory(scratch, name) {
	return join(scratch, 'transaction_logs', name);
}

function segmentsOf(scratch, name) {
	return readdirSync(logDirectory(scratch, name))
		.filter((file) => file.endsWith('.txnlog'))
		.sort((a, b) => parseInt(a) - parseInt(b));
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

	/** Opens an aged store with `purgeLogs` replaced by `purge`, which is handed the options and the real purge. */
	async function agedStore(logs, purge, { shortDelay = SHORT_DELAY, hoursAgo } = {}) {
		const scratch = await storeWithAgedSegments(logs, hoursAgo);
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
		// an explicit delay only brings a pass forward: the pass still chooses the delay of the one after it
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

	it('recognizes progress from the paths a real purge returns', async function () {
		const purges = [];
		const { pass, scratch } = await agedStore(
			{ behind: 4 },
			(options, purge) => {
				// the first two passes each reach only part of the backlog, as a cut-short scan does
				const reach = [2.75, 2.25][purges.length];
				const purged = purge(reach ? { ...options, before: Date.now() - reach * HOUR_MS } : options);
				purges.push(purged);
				return purged;
			},
			{ hoursAgo: (position) => [3, 2.5, 2, 2][position] }
		);
		assert.deepStrictEqual([await pass(), await pass()], [SHORT_DELAY, SHORT_DELAY]);
		assert.deepStrictEqual(
			purges.map((purged) => purged.length),
			[1, 1],
			'precondition: each pass purged one segment and left the rest'
		);
		assert.strictEqual(segmentsOf(scratch, 'behind').length, 2);
		assert.strictEqual(await pass(), CADENCE, 'and the pass that removes the rest returns to the retention cadence');
		assert.deepStrictEqual(segmentsOf(scratch, 'behind'), []);
	});

	it('counts a segment whose age reads exactly at the cutoff as still behind', async function () {
		let cutoff;
		const { pass, rootStore, scratch } = await agedStore({ behind: 2 }, (options) => {
			cutoff = options.before;
			return [join(logDirectory(scratch, 'behind'), '1.txnlog')];
		});
		const useLog = rootStore.useLog;
		rootStore.useLog = function (name) {
			const log = useLog.call(this, name);
			if (name !== 'behind' || cutoff === undefined) return log;
			return {
				getStats() {
					const stats = log.getStats();
					// rocksdb-js reports whole milliseconds, so a segment written just before the cutoff reads as this
					return { ...stats, purge: { ...stats.purge, oldestFileAgeMs: Math.floor(Date.now() - cutoff) } };
				},
			};
		};
		assert.strictEqual(await pass(), SHORT_DELAY);
	});

	it('does not count a purge from a log that is no longer behind as progress', async function () {
		const { pass, scratch } = await agedStore({ behind: 2, healthy: 2 }, (options, purge) =>
			purge({ ...options, name: 'healthy' })
		);
		const first = await pass();
		assert.deepStrictEqual(segmentsOf(scratch, 'healthy'), [], 'precondition: the healthy log was purged');
		assert.strictEqual(segmentsOf(scratch, 'behind').length, 2);
		assert.deepStrictEqual([first, await pass(), await pass()], [10_000, 20_000, 40_000]);
	});

	it('keeps the retention cadence, and its backoff, when no log age can be read', async function () {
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

	it("still acts on one log's backlog when another log's age cannot be read", async function () {
		let afterPurge = false;
		const { pass, rootStore } = await agedStore({ behind: 2, unreadable: 2 }, () => {
			afterPurge = true;
			return [];
		});
		const useLog = rootStore.useLog;
		rootStore.useLog = function (name) {
			const log = useLog.call(this, name);
			if (name !== 'unreadable' || !afterPurge) return log;
			return {
				getStats() {
					throw new Error('stats unavailable');
				},
			};
		};
		const delays = [];
		for (let i = 0; i < 3; i++) {
			delays.push(await pass());
			afterPurge = false;
		}
		assert.deepStrictEqual(delays, [10_000, 20_000, 40_000]);
	});

	describe('across stores on one thread', function () {
		let passes;
		const passesOf = (name) => passes.filter((pass) => pass.name === name);
		const blocksFor = (name, blockFor) =>
			function () {
				const started = performance.now();
				while (performance.now() < started + blockFor);
				passes.push({ name, started, freeFrom: performance.now() + 4 * blockFor });
				return [join(this.path, 'transaction_logs', 'behind', '1.txnlog')];
			};
		// Neither store is driven: each loop arms itself at open and re-arms after every pass. A store's first
		// pass is armed before it knows of a backlog and waits for nothing.
		async function slowAndQuickStores(shortDelay) {
			passes = [];
			const slow = await agedStore({ behind: 2 }, blocksFor('slow', 60), { shortDelay });
			const quick = await agedStore({ behind: 2 }, blocksFor('quick', 0), { shortDelay });
			return { slow, quick };
		}
		/**
		 * Parks the store's second pass, the first one its loop arms to drain the backlog, in its WAL sync, and
		 * resolves with the function that lets it go once the pass is there.
		 */
		async function holdSecondSync({ rootStore }) {
			let release;
			let held;
			rootStore.syncWal = async function () {
				if (held || passesOf('quick').length === 0) return;
				held = new Promise((resume) => (release = resume));
				await held;
			};
			await waitFor(() => release, { timeout: 30_000, message: 'the pass never reached its WAL sync' });
			return release;
		}
		function assertThreadWasFree(pass) {
			const earlier = passes.slice(0, passes.indexOf(pass));
			const freeFrom = Math.max(...earlier.map((other) => other.freeFrom));
			// a timer can fire a millisecond early
			assert.ok(
				pass.started >= freeFrom - 2,
				`a ${pass.name} pass started ${Math.round(freeFrom - pass.started)}ms before the thread had its idle time`
			);
		}

		it('holds a catch-up pass until the thread has been free for four times as long as the last pass blocked it', async function () {
			const { slow, quick } = await slowAndQuickStores(10);
			// without the wait on the WAL sync, a pass purges in the turn that let it through
			for (const { rootStore } of [slow, quick]) rootStore.syncWal = async () => {};
			await waitFor(() => passesOf('slow').length >= 3 && passesOf('quick').length >= 3, {
				timeout: 30_000,
				message: () => `passes ran as ${passes.map((pass) => pass.name)}`,
			});
			for (const name of ['slow', 'quick']) passesOf(name).slice(1).forEach(assertThreadWasFree);
		});

		it('lets no other store start a catch-up pass while one waits on its WAL sync', async function () {
			const shortDelay = 400;
			const { slow, quick } = await slowAndQuickStores(shortDelay);
			slow.rootStore.syncWal = async () => {};
			const release = await holdSecondSync(quick);
			try {
				const slowBefore = passesOf('slow').length;
				// Long enough for the slow store's next timer to come due, and shorter than the held pass keeps
				// other stores waiting.
				await delay((shortDelay * 3) / 4);
				assert.strictEqual(passesOf('slow').length, slowBefore, 'another store purged during the held pass');
			} finally {
				release();
			}
			await waitFor(() => passesOf('quick').length > 1 && passesOf('slow').length > 1, {
				timeout: 30_000,
				message: () => `passes ran as ${passes.map((pass) => pass.name)}`,
			});
			for (const name of ['slow', 'quick']) passesOf(name).slice(1).forEach(assertThreadWasFree);
		});

		it('purges nothing in a pass whose WAL sync another pass overtook', async function () {
			// the idle time the slow pass leaves owed ends before the held pass would let other stores in
			const { slow, quick } = await slowAndQuickStores(400);
			slow.rootStore.syncWal = async () => {};
			const release = await holdSecondSync(quick);
			const quickBefore = passesOf('quick').length;
			try {
				// an explicit pass waits for nothing
				await slow.pass();
			} finally {
				release();
			}
			await waitFor(() => passesOf('quick').length > quickBefore, {
				timeout: 30_000,
				message: () => `passes ran as ${passes.map((pass) => pass.name)}`,
			});
			assertThreadWasFree(passesOf('quick')[quickBefore]);
		});
	});

	describe('against the native scan budget', function () {
		const AGED_SEGMENTS = 600;
		let children = [];

		afterEach(async function () {
			for (const { child, settled } of children.splice(0)) {
				if (child.pid !== undefined && child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
				await settled;
			}
		});

		function runChild(scanBudget, options) {
			const child = fork(join(__dirname, 'fixtures', 'auditCleanupCatchUp.cjs'), [JSON.stringify(options)], {
				stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
				env: { ...process.env, ROCKSDB_JS_PURGE_SCAN_MS: String(scanBudget) },
			});
			// a child that failed to spawn emits 'error' and never 'exit'
			const settled = new Promise((resolve) => child.once('exit', resolve).once('error', resolve));
			children.push({ child, settled });
			let stderr = '';
			child.stderr.on('data', (chunk) => (stderr = (stderr + chunk).slice(-8192)));
			return new Promise((resolve, reject) => {
				const timer = setTimeout(() => reject(new Error(`child timed out: ${stderr}`)), 150_000);
				const fail = (error) => {
					clearTimeout(timer);
					reject(error);
				};
				child.once('message', (message) => {
					clearTimeout(timer);
					if (message.type === 'error') reject(new Error(message.message));
					else resolve(message.result);
				});
				child.once('error', fail);
				child.once('exit', (code, signal) => fail(new Error(`child exited ${code}/${signal}: ${stderr}`)));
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
			// nothing (the stalled case, tested below), and the next takes the rest with twice the budget, up to
			// past the 2s a production pass has.
			const shortDelay = 5;
			const runs = [];
			for (let scanBudget = 1; scanBudget <= 2048 && agedLeft().length > 0; scanBudget *= 2) {
				runs.push(
					await runChild(scanBudget, {
						dir: scratch,
						log: 'backlog',
						retention: HOUR_MS,
						shortDelay,
						agedSegments: agedLeft().length,
						giveUpAfterEmptyPasses: 3,
					})
				);
			}
			assert.deepStrictEqual(agedLeft(), [], 'every aged segment was purged');

			const purging = runs.flatMap((run) => run.calls).filter((call) => call.purged > 0);
			// A host that reads every segment inside the smallest budget leaves nothing to catch up on: the rule
			// itself is covered above, with purges that are cut short by construction.
			if (purging.length < 2) return this.skip();
			for (const run of runs) {
				assert.deepStrictEqual(
					run.purgedFrom,
					run.purgedFrom.map(() => run.logDirectory),
					'purged files are reported under the directory the log stats name'
				);
				run.calls.forEach((call, index) => {
					if (index > 0 && run.calls[index - 1].purged > 0)
						assert.strictEqual(call.scheduledAfter, shortDelay, 'a pass that purged was followed at the short delay');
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
			assert.deepStrictEqual(
				result.calls.slice(1).map((call) => call.scheduledAfter),
				expected
			);
			result.calls.slice(1).forEach((call, index) => {
				const gap = call.at - result.calls[index].at;
				// a timer can fire a millisecond early
				assert.ok(gap >= expected[index] - 2, `pass ${index + 2} ran ${gap}ms after the one before`);
			});
		});
	});
});
