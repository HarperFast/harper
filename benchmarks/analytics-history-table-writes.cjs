'use strict';
/**
 * Analytics history (harper#5438): what the system database gains per aggregation cycle with `analytics.history` off
 * and on. Each mode runs the real cycle (`runAggregationCycle`) over one report per cycle, so the rows take the path
 * a node's take: `hdb_analytics` with the setting off, the history store alone with it on. Sizes are directory sizes
 * after a flush, so the system database's figure includes its transaction log; with the setting off it also holds
 * the one marker record written and deleted to wait for the cycles' writes. The cases share one root, in sequence. The cycles run back to back, so the
 * store's figure is tier-1 entries as written, before any rollup or expiry, and `cycleMs` is what the caller awaits:
 * with the setting off the table writes are still queued when it ends, with it on the entry is committed.
 *
 *   npm run build && npx mocha benchmarks/analytics-history-table-writes.cjs
 *   ANALYTICS_HISTORY_BENCH_SCALES=76 ANALYTICS_HISTORY_BENCH_CYCLES=60 npx mocha benchmarks/analytics-history-table-writes.cjs
 */
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { performance } = require('node:perf_hooks');
const { setTimeout: delay } = require('node:timers/promises');
const { ensureSystemTables } = require('../unitTests/testUtils');
const { setProperty } = require('#src/utility/environment/environmentManager');
const { CONFIG_PARAMS } = require('#src/utility/hdbTerms');
const { databases } = require('#src/resources/databases');
const { server } = require('#src/server/Server');
const analytics = require('#src/resources/analytics/write');
const {
	getHistoryStore,
	closeHistoryStore,
	historyStorePath,
	resetHistoryForTests,
} = require('#src/resources/analytics/history');
const { binValues } = require('#src/resources/analytics/historyHistogram');
const { getNextMonotonicTime } = require('#src/utility/lmdb/commonUtility');

const SCALES = (process.env.ANALYTICS_HISTORY_BENCH_SCALES || '76,764').split(',').map(Number);
const CYCLES = Number(process.env.ANALYTICS_HISTORY_BENCH_CYCLES || 240);
const PERIOD = 50;
const CYCLES_PER_HOUR = 60;
const LOG_SPREAD = Math.log(1000) / 6;

let seed = 1;
function random() {
	seed = (seed * 16807) % 2147483647;
	return (seed - 1) / 2147483646;
}

/** One thread's report of a period: about 12% latency series with bucket counts, the rest counters. */
function reportFor(scale, mode) {
	const latency = Math.max(1, Math.round(scale * 0.12));
	const metrics = [];
	for (let i = 0; i < scale; i++) {
		const count = 1 + Math.floor(random() * 500);
		if (i >= latency) {
			metrics.push({ metric: `bench-${mode}-count-${i % 6}`, path: 'route' + Math.floor(i / 6), count, total: count });
			continue;
		}
		const values = new Float32Array(count);
		const center = 1 + random() * 50;
		let total = 0;
		for (let v = 0; v < count; v++) {
			const normal = Math.sqrt(-2 * Math.log(1 - random())) * Math.cos(2 * Math.PI * random());
			total += values[v] = center * Math.exp(LOG_SPREAD * normal);
		}
		metrics.push({
			metric: `bench-${mode}-duration`,
			path: 'route' + i,
			method: 'GET',
			type: 'rest',
			count,
			mean: total / count,
			histogram: binValues(values, total),
		});
	}
	return { threadId: 1, period: 1000, metrics };
}

function directorySize(directory) {
	if (!fs.existsSync(directory)) return 0;
	let size = 0;
	for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
		const file = path.join(directory, entry.name);
		size += entry.isDirectory() ? directorySize(file) : fs.statSync(file).size;
	}
	return size;
}

const kb = (bytes) => Math.round((bytes / 1024) * 10) / 10;

describe('system database growth from analytics aggregates, analytics.history off and on', function () {
	this.timeout(0);
	const results = [];

	before(async () => {
		await ensureSystemTables();
		server.hostname ||= 'analytics-history-bench';
		setProperty(CONFIG_PARAMS.ANALYTICS_REPLICATE, false);
		// an hour, so the scheduler a first report starts never runs a cycle of its own
		setProperty(CONFIG_PARAMS.ANALYTICS_AGGREGATEPERIOD, 3600);
		// tier 1 alone: a cycle is an entry of it
		setProperty(CONFIG_PARAMS.ANALYTICS_HISTORYFINESTPERIOD, 3600);
	});

	after(async () => {
		await closeHistoryStore();
		console.log(JSON.stringify(results, null, '\t'));
		for (const result of results)
			console.log(
				`${result.scale} series, history ${result.history ? 'on ' : 'off'} | system db ${result.systemKBPerHour} KB/h ` +
					`at ${result.systemDirectory} (${result.tableRowsPerCycle} rows/cycle) | history store ${result.storeKBPerHour} KB/h | cycle ${result.cycleMs} ms`
			);
	});

	for (const scale of SCALES)
		for (const history of [false, true])
			it(`${scale} series per period, history ${history ? 'on' : 'off'}`, async () => {
				await closeHistoryStore();
				setProperty(CONFIG_PARAMS.ANALYTICS_HISTORY, history);
				resetHistoryForTests();
				const table = databases.system.hdb_analytics;
				const systemDirectory = table.primaryStore.path;
				// a cycle does not await its table writes; this one is issued after them
				const afterTableWrites = async () => {
					const marker = [getNextMonotonicTime(), 0];
					await table.put(marker, { metric: 'bench-marker' });
					await table.delete(marker);
				};
				const flush = async () => {
					await table.primaryStore.flush?.();
					await getHistoryStore()?.db.flush();
				};
				const tableRowsSince = (from) => {
					let rows = 0;
					// the deleted marker stays as an entry without a value
					for (const { value } of table.primaryStore.getRange({ start: [from], end: [Infinity] })) if (value) rows++;
					return rows;
				};
				const cycle = async () => {
					analytics.addAnalyticsReport(reportFor(scale, history ? 'on' : 'off'));
					// just past the end of the report's period, so the cycle works that one and no empty one
					const end = (Math.floor(getNextMonotonicTime() / PERIOD) + 1) * PERIOD;
					while (getNextMonotonicTime() < end) await delay(1);
					const start = performance.now();
					await analytics.runAggregationCycle(PERIOD, PERIOD);
					return performance.now() - start;
				};
				// the first cycles open the store and define its series; steady state is what a node repeats
				for (let i = 0; i < 5; i++) await cycle();
				await afterTableWrites();
				await flush();
				const systemBefore = directorySize(systemDirectory);
				const storeBefore = directorySize(historyStorePath());
				const measuredFrom = Math.floor(getNextMonotonicTime() / PERIOD) * PERIOD;
				let elapsed = 0;
				for (let i = 0; i < CYCLES; i++) elapsed += await cycle();
				// with history on the marker is written after the sizes are read, so the window holds only what cycles wrote
				if (!history) await afterTableWrites();
				await flush();
				const systemBytes = directorySize(systemDirectory) - systemBefore;
				const storeBytes = directorySize(historyStorePath()) - storeBefore;
				if (history) await afterTableWrites();
				const rowsPerCycle = tableRowsSince(measuredFrom) / CYCLES;
				if (history) {
					assert.strictEqual(rowsPerCycle, 0, 'history on writes no hdb_analytics row');
					let entries = 0;
					for (const { blocks } of getHistoryStore().entries(0, measuredFrom, `bench-on-duration`, false))
						if (blocks.get(`bench-on-duration`)) entries++;
					assert.strictEqual(entries, CYCLES, 'every cycle is a tier-1 entry');
				} else assert.ok(rowsPerCycle >= scale, `history off writes its rows (${rowsPerCycle} per cycle)`);
				results.push({
					scale,
					history,
					systemDirectory: path.basename(systemDirectory),
					cycles: CYCLES,
					tableRowsPerCycle: Math.round(rowsPerCycle * 10) / 10,
					systemKBPerHour: kb((systemBytes / CYCLES) * CYCLES_PER_HOUR),
					storeKBPerHour: kb((storeBytes / CYCLES) * CYCLES_PER_HOUR),
					cycleMs: Math.round((elapsed / CYCLES) * 100) / 100,
				});
			});
});
