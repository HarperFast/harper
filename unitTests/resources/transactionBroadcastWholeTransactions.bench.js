/**
 * Benchmark: the commit broadcast's per-record delivery cost (notifyFromTransactionData), with collection subscribers
 * that take transactions, as opted-out subscribers alone, sharing each pass with `wholeTransactions` subscribers, and
 * sharing it with `reportProgress` consumers (which track each record's key whether or not anything opts in).
 *
 * Subscribers are registered with addSubscription and a counting listener, so the measurement is the broadcaster's
 * own work (log read, routing, transaction tracking), not the table's event building. Passes are held while a round's
 * transactions commit, then one write releases a single draining pass (yielding every 256 records, as in production).
 *
 * The same file runs against a build without the option: `wholeTransactions` is then an ignored option, so a mixed
 * round measures N + M opted-out subscribers.
 *
 * `BENCH_VIA=table` subscribes through `Table.subscribe` instead, so the measurement includes the table's event
 * building and listener dispatch; that mode runs the opted-out round and the round with opted-in subscribers.
 *
 * `BENCH_TABLES=N` writes each transaction's records round-robin across N tables of one database, each with a
 * subscriber, so a transaction touches every table (the opted-in tracking's widest case). `BENCH_IDLE_OPTED_IN=M`
 * adds a round with M opted-in subscribers on a table nothing writes to, and `BENCH_UNREACHED_OPTED_IN=M` one with M
 * opted-in subscribers on the written table, each to an id prefix no write reaches.
 *
 * Run via: `npx mocha unitTests/resources/transactionBroadcastWholeTransactions.bench.js`; for one-record
 * transactions, `BENCH_TRANSACTIONS=5000 BENCH_RECORDS_PER_TRANSACTION=1`; `BENCH_OPTED_IN=0 BENCH_PROGRESS=0` keeps
 * every round opted out, so nothing in the process ever opts in.
 */
const assert = require('node:assert');
const { setupTestDBPath } = require('../testUtils');
const { table } = require('#src/resources/databases');
const { transaction } = require('#src/resources/transaction');
const { addSubscription } = require('#src/resources/transactionBroadcast');
const { setMainIsWorker } = require('#src/server/threads/manageThreads');

const OPTED_OUT = Number(process.env.BENCH_OPTED_OUT) || 20;
const OPTED_IN = Number(process.env.BENCH_OPTED_IN ?? 4);
const PROGRESS = Number(process.env.BENCH_PROGRESS ?? 2);
const TRANSACTIONS = Number(process.env.BENCH_TRANSACTIONS) || 500;
const RECORDS_PER_TRANSACTION = Number(process.env.BENCH_RECORDS_PER_TRANSACTION) || 50;
const ROUNDS = Number(process.env.BENCH_ROUNDS) || 15;
const VIA_TABLE = process.env.BENCH_VIA === 'table';
const TABLES = Number(process.env.BENCH_TABLES) || 1;
const IDLE_OPTED_IN = Number(process.env.BENCH_IDLE_OPTED_IN ?? 0);
const UNREACHED_OPTED_IN = Number(process.env.BENCH_UNREACHED_OPTED_IN ?? 0);
// a build without the option sends no replayed, so its opted-in round is not waited on
const SENDS_REPLAYED = typeof require('#src/resources/transactionBroadcast').fenceWholeTransactions === 'function';

const turn = () => new Promise(setImmediate);

function median(values) {
	const sorted = [...values].sort((a, b) => a - b);
	return sorted[Math.floor(sorted.length / 2)];
}

describe('commit broadcast delivery to transactional collection subscribers', function () {
	this.timeout(600_000);
	let T;
	let tables;
	let idle;
	let sequence = 0;
	const benchTable = (name) =>
		table({
			table: name,
			database: 'whole_transactions_bench',
			audit: true,
			attributes: [{ name: 'id', isPrimaryKey: true }, { name: 'value' }],
		});

	before(async function () {
		setupTestDBPath();
		setMainIsWorker(true);
		T = benchTable('WholeTransactionsBench');
		tables = [T];
		for (let i = 1; i < TABLES; i++) tables.push(benchTable(`WholeTransactionsBench${i}`));
		if (IDLE_OPTED_IN) idle = benchTable('WholeTransactionsBenchIdle');
		await T.put('seed', { value: 0 });
		if (!T.auditStore.reusableIterable) this.skip();
	});

	function subscribe(count, options, counter, target = T, keyOf = () => null) {
		const subscriptions = [];
		for (let i = 0; i < count; i++) {
			const subscription = addSubscription(
				target,
				keyOf(i),
				function (id, auditRecord) {
					if (auditRecord.type !== 'end_txn') counter.delivered++;
				},
				0,
				options
			);
			subscription.includeDescendants = true;
			subscription.supportsTransactions = true;
			subscriptions.push(subscription);
		}
		return subscriptions;
	}

	async function subscribeViaTable(count, counter, wholeTransactions = false) {
		const subscriptions = [];
		for (let i = 0; i < count; i++) {
			let replayed;
			const isReplayed = new Promise((resolve) => (replayed = resolve));
			subscriptions.push(
				await T.subscribe({
					isCollection: true,
					omitCurrent: true,
					...(wholeTransactions && { wholeTransactions, startTime: Date.now() }),
					listener(event) {
						if (event.type === 'put') counter.delivered++;
						else if (event.type === 'replayed') replayed();
					},
				})
			);
			if (wholeTransactions && SENDS_REPLAYED) await isReplayed;
		}
		return subscriptions;
	}

	async function round(optedIn, progress = 0, idleOptedIn = 0, unreachedOptedIn = 0) {
		const counter = { delivered: 0 };
		const subscriptions = VIA_TABLE
			? [...(await subscribeViaTable(OPTED_OUT, counter)), ...(await subscribeViaTable(optedIn, counter, true))]
			: [
					...subscribe(OPTED_OUT, undefined, counter),
					...subscribe(optedIn, { wholeTransactions: true }, counter),
					...subscribe(progress, { reportProgress: true }, counter),
					...tables.slice(1).flatMap((other) => subscribe(1, undefined, counter, other)),
					...subscribe(idleOptedIn, { wholeTransactions: true }, counter, idle),
					...subscribe(unreachedOptedIn, { wholeTransactions: true }, counter, T, (i) => `unreached${i}/`),
				];
		// the table's subscribers keep the registry, so a probe reads it and leaves
		const probe = VIA_TABLE ? addSubscription(T, null, () => {}, 0) : subscriptions[0];
		const registry = probe.subscriptions.tables.envs;
		if (VIA_TABLE) probe.end();
		try {
			await turn();
			registry.passYielded = registry.notifyScheduled = true;
			let rowsOnT = 0;
			for (let t = 0; t < TRANSACTIONS; t++) {
				await transaction({}, async (context) => {
					for (let r = 0; r < RECORDS_PER_TRANSACTION; r++) {
						if (r % TABLES === 0) rowsOnT++;
						await tables[r % TABLES].put(`r${sequence++}`, { value: r }, context);
					}
				});
			}
			const subscribers = OPTED_OUT + optedIn + progress;
			const rowsElsewhere = TRANSACTIONS * RECORDS_PER_TRANSACTION - rowsOnT;
			// every record on T, plus the release write, to each of its subscribers, and each other row to its table's one
			const expected = (rowsOnT + 1) * subscribers + (VIA_TABLE ? 0 : rowsElsewhere);
			registry.passYielded = registry.notifyScheduled = false;
			const cpuStart = process.cpuUsage();
			const start = process.hrtime.bigint();
			await T.put(`r${sequence++}`, { value: -1 });
			// through the pass's end, so the time includes the last end_txn and a duplicate delivery is counted
			while (counter.delivered < expected || registry.notifyScheduled || registry.passYielded || registry.dispatching)
				await turn();
			const wallMs = Number(process.hrtime.bigint() - start) / 1e6;
			const cpu = process.cpuUsage(cpuStart);
			assert.strictEqual(counter.delivered, expected);
			return {
				wallMs,
				cpuMs: (cpu.user + cpu.system) / 1000,
				deliveries: expected,
				records: TRANSACTIONS * RECORDS_PER_TRANSACTION + 1,
			};
		} finally {
			registry.passYielded = registry.notifyScheduled = false;
			for (const subscription of subscriptions) subscription.end();
		}
	}

	it(`delivers ${TRANSACTIONS}x${RECORDS_PER_TRANSACTION} records to ${OPTED_OUT} opted-out subscribers, alone, with ${OPTED_IN} opted-in and with ${PROGRESS} progress consumers`, async function () {
		if (VIA_TABLE) {
			await round(0);
			await round(OPTED_IN);
			const alone = [];
			const mixed = [];
			for (let i = 0; i < ROUNDS; i++) {
				alone.push(await round(0));
				mixed.push(await round(OPTED_IN));
			}
			const perRecord = (results) => median(results.map((r) => (r.cpuMs * 1e6) / r.records)).toFixed(0);
			console.log(
				`${OPTED_OUT} opted-out via Table.subscribe: median cpu per record ${perRecord(alone)} ns (${alone.length} rounds)`
			);
			console.log(
				`${OPTED_OUT} opted-out + ${OPTED_IN} wholeTransactions via Table.subscribe: median cpu per record ${perRecord(mixed)} ns (${mixed.length} rounds)`
			);
			return;
		}
		// warm-up
		await round(0);
		await round(OPTED_IN);
		await round(0, PROGRESS);
		if (IDLE_OPTED_IN) await round(0, 0, IDLE_OPTED_IN);
		if (UNREACHED_OPTED_IN) await round(0, 0, 0, UNREACHED_OPTED_IN);
		const alone = [];
		const mixed = [];
		const progress = [];
		const idleRounds = [];
		const unreachedRounds = [];
		for (let i = 0; i < ROUNDS; i++) {
			alone.push(await round(0));
			mixed.push(await round(OPTED_IN));
			progress.push(await round(0, PROGRESS));
			if (IDLE_OPTED_IN) idleRounds.push(await round(0, 0, IDLE_OPTED_IN));
			if (UNREACHED_OPTED_IN) unreachedRounds.push(await round(0, 0, 0, UNREACHED_OPTED_IN));
		}
		const report = (name, results) => {
			const perDelivery = results.map((r) => (r.cpuMs * 1e6) / r.deliveries);
			const perRecord = results.map((r) => (r.cpuMs * 1e6) / r.records);
			console.log(
				`${name}: median wall ${median(results.map((r) => r.wallMs)).toFixed(1)} ms, median cpu ${median(
					results.map((r) => r.cpuMs)
				).toFixed(
					1
				)} ms, median cpu per record ${median(perRecord).toFixed(0)} ns, per delivery ${median(perDelivery).toFixed(1)} ns (${results[0].deliveries} deliveries/round, ${results.length} rounds)`
			);
		};
		report(`${OPTED_OUT} opted-out alone`, alone);
		report(`${OPTED_OUT} opted-out + ${OPTED_IN} wholeTransactions`, mixed);
		report(`${OPTED_OUT} opted-out + ${PROGRESS} reportProgress`, progress);
		if (IDLE_OPTED_IN)
			report(`${OPTED_OUT} opted-out + ${IDLE_OPTED_IN} wholeTransactions on an idle table`, idleRounds);
		if (UNREACHED_OPTED_IN)
			report(`${OPTED_OUT} opted-out + ${UNREACHED_OPTED_IN} wholeTransactions no write reaches`, unreachedRounds);
	});
});
