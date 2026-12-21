'use strict';
/**
 * Seeds a node's history store with real 1 s entries for run.mjs's read phase: FINE_SEED_SECONDS entries ending now,
 * each one 1 s window of four threads' reports (PeriodAggregate, as the runner folds them), then rolls them up as a
 * running node would have. Run with mocha so the analytics modules get the test environment:
 *   FINE_SEED_PATH=<root>/database/`analytics`/history FINE_SEED_SCALE=764 npx mocha benchmarks/analytics-fine-tier-live/seed.cjs
 */
const { performance } = require('node:perf_hooks');
const analytics = require('#src/resources/analytics/write');
const { HistoryStore, DEFAULT_TIERS } = require('#src/resources/analytics/historyStore');
const { configureFineTierForBenchmarks, withFineTier } = require('#src/resources/analytics/fineTier');
const { binValues } = require('#src/resources/analytics/historyHistogram');

const SCALE = Number(process.env.FINE_SEED_SCALE || 76);
const SECONDS = Number(process.env.FINE_SEED_SECONDS || 3600);
const VALUES = 1000;
const LOG_SPREAD = Math.log(1000) / 6;
let seed = 1;
const random = () => {
	seed = (seed * 16807) % 2147483647;
	return (seed - 1) / 2147483646;
};

function window(scale) {
	const latency = Math.max(1, Math.round(scale * 0.12));
	const scratch = new Float32Array(VALUES);
	const aggregate = new analytics.PeriodAggregate(1000);
	for (let thread = 1; thread <= 4; thread++) {
		const metrics = [];
		for (let i = 0; i < scale; i++) {
			if (i >= latency) {
				const count = 1 + Math.floor(random() * 500);
				metrics.push({ metric: `bench-count-${i % 6}`, path: 'route' + Math.floor(i / 6), count, total: count });
				continue;
			}
			const center = 1 + (i % 50);
			let total = 0;
			for (let v = 0; v < VALUES; v++) {
				const normal = Math.sqrt(-2 * Math.log(1 - random())) * Math.cos(2 * Math.PI * random());
				total += scratch[v] = center * Math.exp(LOG_SPREAD * normal);
			}
			metrics.push({
				metric: 'bench-duration',
				path: 'route' + i,
				method: 'GET',
				type: 'rest',
				count: VALUES,
				mean: total / VALUES,
				histogram: binValues(scratch, total),
			});
		}
		aggregate.add({ threadId: thread, metrics });
	}
	const histograms = aggregate.finish();
	const rows = [];
	for (const [key, row] of aggregate.actions) rows.push({ row, histogram: histograms.get(key) });
	return rows;
}

describe('seed analytics history with 1 s entries', function () {
	this.timeout(0);
	it(`writes ${SECONDS} entries of ${SCALE} series`, async () => {
		configureFineTierForBenchmarks({ mode: 'base', ms: 1000 });
		const { tiers } = withFineTier(DEFAULT_TIERS, 60000);
		const store = new HistoryStore(process.env.FINE_SEED_PATH, tiers, 0);
		const windows = [window(SCALE), window(SCALE), window(SCALE), window(SCALE)];
		const end = Date.now() - 2000;
		const start = end - SECONDS * 1000;
		let began = performance.now();
		for (let s = 0; s < SECONDS; s++) {
			const rows = windows[s % windows.length].map(({ row, histogram }) => ({
				row: { ...row, time: start + s * 1000 },
				histogram,
			}));
			await store.writeCycle({ rows, min: start + s * 1000 }, 0);
		}
		const writeMs = performance.now() - began;
		await store.maintain();
		began = performance.now();
		let buckets = 0;
		for (let tier = 0; tier < tiers.length - 1; tier++) {
			for (;;) {
				const folded = await store.rollup(tier);
				buckets += folded;
				if (!folded) break;
			}
		}
		const rollupMs = performance.now() - began;
		await store.maintain();
		store.close();
		console.log('SEED ' + JSON.stringify({ scale: SCALE, seconds: SECONDS, start, end, writeMs, rollupMs, buckets }));
	});
});
