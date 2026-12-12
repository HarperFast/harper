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
 * `BENCH_VIA=table` subscribes the opted-out subscribers through `Table.subscribe` instead, so the measurement
 * includes the table's event building and listener dispatch; that mode runs the opted-out round only.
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

const turn = () => new Promise(setImmediate);

function median(values) {
	const sorted = [...values].sort((a, b) => a - b);
	return sorted[Math.floor(sorted.length / 2)];
}

describe('commit broadcast delivery to transactional collection subscribers', function () {
	this.timeout(600_000);
	let T;
	let sequence = 0;

	before(async function () {
		setupTestDBPath();
		setMainIsWorker(true);
		T = table({
			table: 'WholeTransactionsBench',
			database: 'whole_transactions_bench',
			audit: true,
			attributes: [{ name: 'id', isPrimaryKey: true }, { name: 'value' }],
		});
		await T.put('seed', { value: 0 });
		if (!T.auditStore.reusableIterable) this.skip();
	});

	function subscribe(count, options, counter) {
		const subscriptions = [];
		for (let i = 0; i < count; i++) {
			const subscription = addSubscription(
				T,
				null,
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

	async function subscribeViaTable(count, counter) {
		const subscriptions = [];
		for (let i = 0; i < count; i++) {
			subscriptions.push(
				await T.subscribe({
					isCollection: true,
					omitCurrent: true,
					listener(event) {
						if (event.type === 'put') counter.delivered++;
					},
				})
			);
		}
		return subscriptions;
	}

	async function round(optedIn, progress = 0) {
		const counter = { delivered: 0 };
		const subscriptions = VIA_TABLE
			? await subscribeViaTable(OPTED_OUT, counter)
			: [
					...subscribe(OPTED_OUT, undefined, counter),
					...subscribe(optedIn, { wholeTransactions: true }, counter),
					...subscribe(progress, { reportProgress: true }, counter),
				];
		// the table's subscribers keep the registry, so a probe reads it and leaves
		const probe = VIA_TABLE ? addSubscription(T, null, () => {}, 0) : subscriptions[0];
		const registry = probe.subscriptions.tables.envs;
		if (VIA_TABLE) probe.end();
		try {
			await turn();
			registry.passYielded = registry.notifyScheduled = true;
			for (let t = 0; t < TRANSACTIONS; t++) {
				await transaction({}, async (context) => {
					for (let r = 0; r < RECORDS_PER_TRANSACTION; r++) {
						await T.put(`r${sequence++}`, { value: r }, context);
					}
				});
			}
			const subscribers = OPTED_OUT + optedIn + progress;
			// every record, plus the release write, to every subscriber
			const expected = (TRANSACTIONS * RECORDS_PER_TRANSACTION + 1) * subscribers;
			registry.passYielded = registry.notifyScheduled = false;
			const cpuStart = process.cpuUsage();
			const start = process.hrtime.bigint();
			await T.put(`r${sequence++}`, { value: -1 });
			while (counter.delivered < expected) await turn();
			const wallMs = Number(process.hrtime.bigint() - start) / 1e6;
			const cpu = process.cpuUsage(cpuStart);
			assert.ok(counter.delivered >= expected);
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
			const results = [];
			for (let i = 0; i < ROUNDS; i++) results.push(await round(0));
			const perRecord = results.map((r) => (r.cpuMs * 1e6) / r.records);
			console.log(
				`${OPTED_OUT} opted-out via Table.subscribe: median cpu per record ${median(perRecord).toFixed(0)} ns (${results.length} rounds)`
			);
			return;
		}
		// warm-up
		await round(0);
		await round(OPTED_IN);
		await round(0, PROGRESS);
		const alone = [];
		const mixed = [];
		const progress = [];
		for (let i = 0; i < ROUNDS; i++) {
			alone.push(await round(0));
			mixed.push(await round(OPTED_IN));
			progress.push(await round(0, PROGRESS));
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
	});
});
