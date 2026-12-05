/**
 * Benchmark: what the plugin-facing transaction-log position calls cost (harper#4516), and that a subscriber which
 * does not ask for positions pays nothing for them. In process, through the real broadcast, table subscription and
 * transaction logs.
 * Run via: npm run build && npx mocha unitTests/resources/logPositionsApi.bench.js
 * LOG_POSITIONS_BENCH_SUBSCRIBERS: untracked table-wide subscribers in the delivery measurement (default 200).
 * LOG_POSITIONS_BENCH_WRITES: transactions in it (default 2000) and in the log the reads measure (default 100000,
 * _LOG). LOG_POSITIONS_BENCH_ROUNDS: rounds per measurement (default 5).
 * On a build without `readLogEvents` (an earlier head) only the untracked and tracked delivery measurements run.
 */
const { setupTestDBPath } = require('../testUtils.js');
const { table } = require('#src/resources/databases');
const { transaction } = require('#src/resources/transaction');
const { waitFor } = require('../waitFor.js');
const { LOG_CURSORS } = require('#src/resources/subscriptionCheckpoint');

const SUBSCRIBERS = Number(process.env.LOG_POSITIONS_BENCH_SUBSCRIBERS ?? 200);
const WRITES = Number(process.env.LOG_POSITIONS_BENCH_WRITES ?? 2000);
const LOG = Number(process.env.LOG_POSITIONS_BENCH_LOG ?? 100_000);
const ROUNDS = Number(process.env.LOG_POSITIONS_BENCH_ROUNDS ?? 5);

let sequence = 0;
function freshTable() {
	const name = `LogPositionsBench${++sequence}`;
	return table({
		table: name,
		database: `log_positions_bench_${name}`,
		audit: true,
		attributes: [{ name: 'id', isPrimaryKey: true }, { name: 'value' }],
	});
}
const median = (values) => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)];
const cpuMicros = () => {
	const { user, system } = process.cpuUsage();
	return user + system;
};

describe('Transaction-log positions benchmark (harper#4516)', function () {
	if (process.env.HARPER_STORAGE_ENGINE === 'lmdb') return;
	this.timeout(0);
	before(setupTestDBPath);

	it('untracked table-wide delivery', async () => {
		const results = [];
		for (let round = 0; round < ROUNDS; round++) {
			const T = freshTable();
			let delivered = 0;
			const subscriptions = [];
			for (let index = 0; index < SUBSCRIBERS; index++)
				subscriptions.push(await T.subscribe({ omitCurrent: true, listener: () => delivered++ }));
			const startCpu = cpuMicros();
			for (let index = 0; index < WRITES; index++) await T.put(`r${index}`, { value: index });
			await waitFor(() => delivered === SUBSCRIBERS * WRITES, 120_000, 1);
			const cpu = cpuMicros() - startCpu;
			for (const subscription of subscriptions) subscription.end();
			results.push((cpu * 1000) / (SUBSCRIBERS * WRITES));
		}
		console.log(
			`untracked delivery: ${median(results).toFixed(1)} ns CPU per delivered event (median of ${ROUNDS}; ${SUBSCRIBERS} subscribers x ${WRITES} transactions; rounds ${results.map((value) => value.toFixed(1)).join(', ')})`
		);
	});

	it('tracked (durable cursor) delivery of two-record transactions', async () => {
		const results = [];
		for (let round = 0; round < ROUNDS; round++) {
			const T = freshTable();
			let delivered = 0;
			const subscriptions = [];
			for (let index = 0; index < SUBSCRIBERS; index++)
				subscriptions.push(
					await T.subscribe({
						omitCurrent: true,
						reportProgress: true,
						[LOG_CURSORS]: true,
						listener: () => delivered++,
					})
				);
			const startCpu = cpuMicros();
			for (let index = 0; index < WRITES; index += 2)
				await transaction(async (txn) => {
					T.put(`r${index}`, { value: index }, txn);
					T.put(`r${index + 1}`, { value: index + 1 }, txn);
				});
			await waitFor(() => delivered === SUBSCRIBERS * WRITES, 120_000, 1);
			const cpu = cpuMicros() - startCpu;
			for (const subscription of subscriptions) subscription.end();
			results.push((cpu * 1000) / (SUBSCRIBERS * WRITES));
		}
		console.log(
			`tracked delivery: ${median(results).toFixed(1)} ns CPU per delivered event (median of ${ROUNDS}; rounds ${results.map((value) => value.toFixed(1)).join(', ')})`
		);
	});

	it('positioned (logPositions) delivery of two-record transactions', async function () {
		const results = [];
		for (let round = 0; round < ROUNDS; round++) {
			const T = freshTable();
			if (typeof T.readLogEvents !== 'function') return this.skip();
			let delivered = 0;
			const subscriptions = [];
			for (let index = 0; index < SUBSCRIBERS; index++)
				subscriptions.push(await T.subscribe({ omitCurrent: true, logPositions: true, listener: () => delivered++ }));
			const startCpu = cpuMicros();
			for (let index = 0; index < WRITES; index += 2)
				await transaction(async (txn) => {
					T.put(`r${index}`, { value: index }, txn);
					T.put(`r${index + 1}`, { value: index + 1 }, txn);
				});
			await waitFor(() => delivered === SUBSCRIBERS * WRITES, 120_000, 1);
			const cpu = cpuMicros() - startCpu;
			for (const subscription of subscriptions) subscription.end();
			results.push((cpu * 1000) / (SUBSCRIBERS * WRITES));
		}
		console.log(
			`positioned delivery: ${median(results).toFixed(1)} ns CPU per delivered event (median of ${ROUNDS}; rounds ${results.map((value) => value.toFixed(1)).join(', ')})`
		);
	});

	it('untracked delivery beside idle positioned subscribers of another table', async function () {
		const results = [];
		for (let round = 0; round < ROUNDS; round++) {
			const T = freshTable();
			if (typeof T.readLogEvents !== 'function') return this.skip();
			const Idle = table({
				table: `Idle${sequence}`,
				database: `log_positions_bench_LogPositionsBench${sequence}`,
				audit: true,
				attributes: [{ name: 'id', isPrimaryKey: true }, { name: 'value' }],
			});
			let delivered = 0;
			const subscriptions = [];
			for (let index = 0; index < SUBSCRIBERS; index++) {
				subscriptions.push(await T.subscribe({ omitCurrent: true, listener: () => delivered++ }));
				subscriptions.push(await Idle.subscribe({ omitCurrent: true, logPositions: true, listener: () => {} }));
			}
			const startCpu = cpuMicros();
			for (let index = 0; index < WRITES; index++) await T.put(`r${index}`, { value: index });
			await waitFor(() => delivered === SUBSCRIBERS * WRITES, 120_000, 1);
			const cpu = cpuMicros() - startCpu;
			for (const subscription of subscriptions) subscription.end();
			results.push((cpu * 1000) / (SUBSCRIBERS * WRITES));
		}
		console.log(
			`untracked delivery beside ${SUBSCRIBERS} idle positioned subscribers: ${median(results).toFixed(1)} ns CPU per delivered event (median of ${ROUNDS}; rounds ${results.map((value) => value.toFixed(1)).join(', ')})`
		);
	});

	it('positional read and heads', async function () {
		const T = freshTable();
		if (typeof T.readLogEvents !== 'function') return this.skip();
		const from = T.getLogHeads();
		const batch = 100;
		for (let index = 0; index < LOG; index += batch)
			await transaction(async (txn) => {
				for (let offset = 0; offset < batch; offset++) T.put(`r${index + offset}`, { value: index + offset }, txn);
			});
		// one put per transaction for the recovery case
		const beforeTail = T.getLogHeads();
		for (let index = 0; index < 10; index++) await T.put('hot', { value: index });

		const full = [];
		for (let round = 0; round < ROUNDS; round++) {
			const start = performance.now();
			let count = 0;
			for (const _event of T.readLogEvents({ from })) count++;
			full.push(((performance.now() - start) * 1e6) / count);
		}
		const oneRecordFull = [];
		for (let round = 0; round < ROUNDS; round++) {
			const start = performance.now();
			[...T.readLogEvents({ from, id: 'r5' })];
			oneRecordFull.push(((performance.now() - start) * 1e6) / (LOG + 10));
		}
		const recovery = [];
		const recoveryWithHeads = [];
		for (let round = 0; round < ROUNDS * 20; round++) {
			let start = performance.now();
			const events = [...T.readLogEvents({ from: beforeTail, id: 'hot' })];
			recovery.push((performance.now() - start) * 1000);
			if (events.length !== 1) throw new Error(`expected the hot record once, got ${events.length}`);
			const through = T.getLogHeads();
			start = performance.now();
			[...T.readLogEvents({ from: beforeTail, through, id: 'hot' })];
			recoveryWithHeads.push((performance.now() - start) * 1000);
		}
		const store = T.auditStore;
		const cold = [];
		for (let round = 0; round < ROUNDS * 4; round++) {
			store.knownPositions.clear();
			const start = performance.now();
			T.getLogHeads();
			cold.push((performance.now() - start) * 1000);
		}
		const warm = [];
		for (let round = 0; round < ROUNDS * 200; round++) {
			const start = performance.now();
			T.getLogHeads();
			warm.push((performance.now() - start) * 1000);
		}
		const logBytes = store.logByName.get('local').getStats().totalSizeBytes;
		console.log(
			[
				`log: ${LOG / batch} transactions of ${batch} puts + 10, ${(logBytes / 1e6).toFixed(1)} MB`,
				`readLogEvents, whole table from the start: ${median(full).toFixed(0)} ns per event`,
				`readLogEvents, one record from the start: ${median(oneRecordFull).toFixed(0)} ns per log entry walked`,
				`readLogEvents, one record over the last 10 transactions (recovery): ${median(recovery).toFixed(1)} µs per call, ${median(recoveryWithHeads).toFixed(1)} µs given the heads as through`,
				`getLogHeads, first call on the thread (nothing known): ${median(cold).toFixed(1)} µs`,
				`getLogHeads, repeat call: ${median(warm).toFixed(1)} µs`,
			].join('\n')
		);
	});
});
