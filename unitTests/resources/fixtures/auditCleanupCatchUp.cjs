// Child half of auditCleanupCatchUp.test.js. rocksdb-js reads ROCKSDB_JS_PURGE_SCAN_MS once per process, and a
// purge only has to read a segment an earlier process wrote, so the store the parent seeded is opened here.
require('../../mocha.init.js');
const { readdirSync } = require('node:fs');
const { dirname, join } = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { openAuditStore, setAuditRetention } = require('#src/resources/auditStore');
const { removeStorageReclamation } = require('#src/server/storageReclamation');
const { setMainIsWorker } = require('#src/server/threads/manageThreads');
const { RocksDatabase } = require('../../rocksdbBindings.mts').rocksdbBindings();
const { waitFor } = require('../../waitFor');

async function run({ dir, log, retention, shortDelay, passes, agedSegments, giveUpAfterEmptyPasses }) {
	setMainIsWorker(true);
	setAuditRetention(retention, shortDelay);
	const rootStore = new RocksDatabase(dir, { transactionLogMaxSize: 128 }).open();
	const segments = () => readdirSync(join(dir, 'transaction_logs', log)).filter((name) => name.endsWith('.txnlog'));
	const calls = [];
	const purgedFrom = new Set();
	let auditStore;
	const purgeLogs = rootStore.purgeLogs;
	rootStore.purgeLogs = function (options) {
		// the delay the loop chose for this pass, read before the pass replaces it
		const call = { at: performance.now(), scheduledAfter: auditStore.auditCleanupDelay };
		calls.push(call);
		const purged = purgeLogs.call(this, options);
		for (const file of purged) purgedFrom.add(dirname(file));
		call.purged = purged.length;
		return purged;
	};
	const started = performance.now();
	try {
		// nothing below schedules a pass: the open arms the loop
		auditStore = openAuditStore(rootStore);
		// younger than the cutoff, so it must outlive the backlog
		await rootStore.transaction(async (transaction) => {
			const value = Buffer.alloc(256, 1);
			rootStore.useLog(log).addEntry(value, transaction.id);
			rootStore.putSync(`young-${process.pid}`, value, { transaction });
		});
		const finished = () => calls.filter((call) => call.purged !== undefined);
		const purgedSoFar = () => finished().reduce((total, call) => total + call.purged, 0);
		const gaveUp = () =>
			finished().length >= giveUpAfterEmptyPasses &&
			finished()
				.slice(-giveUpAfterEmptyPasses)
				.every((call) => call.purged === 0);
		const report = (extra) => ({
			calls: finished().map(({ at, scheduledAfter, purged }) => ({ at, scheduledAfter, purged })),
			segments: segments(),
			purgedFrom: [...purgedFrom],
			logDirectory: rootStore.useLog(log).getStats().path,
			...extra,
		});
		if (passes) {
			await waitFor(() => finished().length >= passes, {
				timeout: 45_000,
				message: () => `only ${calls.length} of ${passes} passes ran`,
			});
			return report();
		}
		await waitFor(() => purgedSoFar() >= agedSegments || gaveUp(), {
			timeout: 120_000,
			message: () => `${purgedSoFar()} of ${agedSegments} segments purged after ${calls.length} passes`,
		});
		if (gaveUp()) return report({ gaveUp: true });
		const elapsed = performance.now() - started;
		// the pass that emptied the backlog still has to choose its next delay
		await waitFor(() => auditStore.auditCleanupDelay > shortDelay, { timeout: 10_000 });
		const settledPasses = calls.length;
		await delay(shortDelay * 10);
		return report({
			elapsed,
			finalDelay: auditStore.auditCleanupDelay,
			passesAfterSettling: calls.length - settledPasses,
		});
	} finally {
		await auditStore?.stopAuditCleanup();
		removeStorageReclamation(dir);
		if (rootStore.status !== 'closed') rootStore.close();
	}
}

run(JSON.parse(process.argv[2])).then(
	(result) => process.send({ type: 'result', result }, () => process.exit(0)),
	(error) => process.send({ type: 'error', message: error.stack }, () => process.exit(1))
);
