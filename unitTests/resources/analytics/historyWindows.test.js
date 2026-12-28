'use strict';

// A period of finest windows, added up (`addWindow`, `periodRowState`), against the same reports folded into the period
// directly by one `PeriodAggregate`: the first rollup of the history store, and the rows aggregate listeners get.
const assert = require('node:assert');
const { PeriodAggregate } = require('#src/resources/analytics/write');
const {
	REPORT_ROW,
	SUMMED,
	UNBINNED,
	addWindow,
	decodeBlock,
	encodeBlock,
	mergeSeries,
	newState,
	periodRowState,
	stateFromRow,
	stateToRow,
} = require('#src/resources/analytics/historyBlock');
const { binValues, PERCENTILES, RELATIVE_ERROR } = require('#src/resources/analytics/historyHistogram');
const { SERIES_ATTRIBUTES } = require('#src/resources/analytics/metadata');

const WINDOW = 100;
const PERIOD = 600;
const WINDOWS = PERIOD / WINDOW;

function sampled(fields, values) {
	const total = values.reduce((sum, value) => sum + value, 0);
	return {
		...fields,
		mean: total / values.length,
		count: values.length,
		histogram: binValues(Float32Array.from(values), total),
	};
}

// what three threads report, about every 30 ms, across a period's windows: `at` is each report's arrival
function reportsOf({ windows = [...Array(WINDOWS).keys()], perWindow = 3 } = {}) {
	const reports = [];
	let n = 0;
	for (const window of windows) {
		for (let slot = 0; slot < perWindow; slot++) {
			for (const threadId of [1, 2, 3]) {
				n++;
				const at = window * WINDOW + slot * 30 + threadId;
				const values = Array.from({ length: 2 + ((n * 7) % 9) }, (_, i) => 1 + ((n * 13 + i * 31) % 97) / 3);
				const metrics = [
					{ metric: 'db-write', path: 'a', count: 1 + (n % 4), total: 10 * (1 + (n % 5)) },
					sampled({ metric: 'duration', path: 'a', method: 'GET' }, values),
					// a measure only some samples carry is weighed by those samples alone
					{ metric: 'callback', path: 'c', always: n % 11, ...(n % 3 === 0 ? { sometimes: n } : {}) },
					{ metric: 'queue', path: 'q', count: 2, maxWait: (n * 17) % 23 },
					{ metric: 'utilization', idle: 100 + (n % 7), active: 5 + (n % 3), utilization: (n % 10) / 10 },
					// a gauge each thread reports once a slot: every window carries each thread's same number of samples
					{ metric: 'memory', threadId, byThread: true, heapUsed: 1000 * threadId + (n % 13) },
					{ metric: 'event-loop-delay', threadId, perThread: true, mean: n % 5, maxDelay: n % 19, count: 50 },
					{
						metric: 'fulltext',
						path: 'index',
						perThread: true,
						cumulative: true,
						sampledAt: at,
						completed: String(9007199254740993n + BigInt(n)),
					},
				];
				reports.push({ at, report: { threadId, metrics } });
			}
		}
	}
	return reports;
}

function labelsOf(row) {
	const labels = {};
	for (const attribute of SERIES_ATTRIBUTES) if (row[attribute] !== undefined) labels[attribute] = row[attribute];
	return labels;
}

/** The period's reports folded directly, as one window of the period's length. */
function direct(reports) {
	const aggregate = new PeriodAggregate(PERIOD);
	for (const { report } of reports) aggregate.add(structuredClone(report));
	const histograms = aggregate.finish();
	return { rows: aggregate.actions, histograms };
}

/** The windows' finished rows, as a finest entry stores each. */
function windowRowsOf(reports) {
	const byWindow = new Map();
	for (const entry of reports) {
		const window = Math.floor(entry.at / WINDOW);
		if (!byWindow.has(window)) byWindow.set(window, []);
		byWindow.get(window).push(entry);
	}
	return [...byWindow.values()].map((inWindow) => {
		const aggregate = new PeriodAggregate(WINDOW);
		for (const { report } of inWindow) aggregate.add(structuredClone(report));
		return aggregate.windowRows(aggregate.finish(), inWindow[inWindow.length - 1].at);
	});
}

/** The windows added up, as the period work and the first rollup add them: by row key, to the period's rows. */
function addedUp(windows) {
	const sums = new Map();
	for (const rows of windows) {
		for (const { key, row, histogram, flags, weights } of rows) {
			const state = stateFromRow(row, histogram, flags, weights);
			const sum = sums.get(key);
			if (sum) addWindow(sum.state, state);
			else sums.set(key, { labels: labelsOf(row), state: addWindow(newState(), state) });
		}
	}
	const rows = new Map();
	for (const [key, { labels, state }] of sums) {
		const period = periodRowState(state, PERIOD);
		rows.set(key, { row: stateToRow(period, { ...labels }), histogram: period.histogram });
	}
	return rows;
}

function close(actual, expected, label) {
	assert.ok(
		Math.abs(actual - expected) <= Math.abs(expected) * 1e-9,
		`${label}: ${actual}, folded directly ${expected}`
	);
}

describe('analytics history windows added up to a period', () => {
	it('gives the counts, totals, means, peaks and histograms of folding the reports directly', () => {
		const reports = reportsOf();
		const { rows: expected, histograms } = direct(reports);
		const added = addedUp(windowRowsOf(reports));
		assert.deepStrictEqual([...added.keys()].sort(), [...expected.keys()].sort());

		for (const key of ['db-write-a', 'callback-c', 'queue-q', 'duration-a-GET']) {
			const { row } = added.get(key);
			const folded = expected.get(key);
			assert.strictEqual(row.count, folded.count, `${key} count`);
			assert.strictEqual(row.period, PERIOD, `${key} period`);
			if (folded.total !== undefined) assert.strictEqual(row.total, folded.total, `${key} total`);
			if (folded.ratio !== undefined) close(row.ratio, folded.ratio, `${key} ratio`);
		}
		for (const [key, measure] of [
			['duration-a-GET', 'mean'],
			['callback-c', 'always'],
			['callback-c', 'sometimes'],
			['utilization', 'idle'],
			['utilization', 'active'],
			['utilization', 'utilization'],
			['memory', 'heapUsed'],
			['memory', 'count'],
		])
			close(added.get(key).row[measure], expected.get(key)[measure], `${key} ${measure}`);
		assert.strictEqual(added.get('queue-q').row.maxWait, expected.get('queue-q').maxWait);
		assert.strictEqual(added.get('utilization').row.count, expected.get('utilization').count, 'one sample a report');

		// per-thread rows add up per thread
		for (const threadId of [1, 2, 3]) {
			const key = `event-loop-delay\0${threadId}`;
			assert.strictEqual(added.get(key).row.count, expected.get(key).count);
			close(added.get(key).row.mean, expected.get(key).mean, `${key} mean`);
			assert.strictEqual(added.get(key).row.maxDelay, expected.get(key).maxDelay);
		}
		// a cumulative series keeps its newest sample whole
		for (const threadId of [1, 2, 3]) {
			const key = `fulltext-index\0${threadId}`;
			assert.strictEqual(added.get(key).row.completed, expected.get(key).completed);
			assert.strictEqual(added.get(key).row.sampledAt, expected.get(key).sampledAt);
		}

		// bucket counts add exactly; percentiles are the merged buckets', so within the bucket error of the direct
		// fold's, which also clamps to the extremes
		const histogram = added.get('duration-a-GET').histogram;
		assert.deepStrictEqual(histogram, histograms.get('duration-a-GET'));
		const row = added.get('duration-a-GET').row;
		for (const [name] of PERCENTILES) {
			const error = Math.abs(row[name] - expected.get('duration-a-GET')[name]) / expected.get('duration-a-GET')[name];
			assert.ok(error <= 2 * RELATIVE_ERROR, `${name}: ${row[name]} vs ${expected.get('duration-a-GET')[name]}`);
		}
	});

	it('adds the windows a period has when some have no report, and keeps the period its length', () => {
		const reports = reportsOf({ windows: [0, 2, 5] });
		const { rows: expected } = direct(reports);
		const added = addedUp(windowRowsOf(reports));
		const { row } = added.get('db-write-a');
		assert.strictEqual(row.count, expected.get('db-write-a').count);
		assert.strictEqual(row.total, expected.get('db-write-a').total);
		assert.strictEqual(row.period, PERIOD, 'a rate over the period stays a rate');
		close(added.get('callback-c').row.sometimes, expected.get('callback-c').sometimes, 'sometimes');
	});

	it('weighs a mean by the samples that carried it, not by the count of its row', () => {
		// window one: 100 samples, one of which carries `sometimes: 0`; window two: one sample carrying `sometimes: 10`
		const first = new PeriodAggregate(WINDOW);
		first.add({ threadId: 1, metrics: [{ metric: 'sparse', count: 99 }] });
		first.add({ threadId: 1, metrics: [{ metric: 'sparse', count: 1, sometimes: 0 }] });
		const second = new PeriodAggregate(WINDOW);
		second.add({ threadId: 1, metrics: [{ metric: 'sparse', count: 1, sometimes: 10 }] });
		const added = addedUp([first, second].map((aggregate) => aggregate.windowRows(aggregate.finish(), 0)));
		assert.strictEqual(added.get('sparse').row.sometimes, 5);
		assert.strictEqual(added.get('sparse').row.count, 101);
	});

	it('counts a window whose only report of a series carries no count as one sample, as a second report would', () => {
		const reports = [
			{ at: 10, report: { threadId: 1, metrics: [{ metric: 'utilization', idle: 80, active: 20, utilization: 0.2 }] } },
			{
				at: 110,
				report: { threadId: 1, metrics: [{ metric: 'utilization', idle: 20, active: 80, utilization: 0.8 }] },
			},
			{
				at: 120,
				report: { threadId: 1, metrics: [{ metric: 'utilization', idle: 50, active: 50, utilization: 0.5 }] },
			},
		];
		const { rows: expected } = direct(reports);
		const { row } = addedUp(windowRowsOf(reports)).get('utilization');
		assert.strictEqual(row.count, expected.get('utilization').count);
		close(row.utilization, expected.get('utilization').utilization, 'utilization');
		close(row.active, expected.get('utilization').active, 'active');
	});

	it('averages a gauge over windows: a thread count is not summed', () => {
		const added = addedUp(windowRowsOf(reportsOf()));
		assert.strictEqual(added.get('memory').row.count, 3, 'three threads in every window');
	});

	it('takes the newest sample of a cumulative series, whichever window it arrived in', () => {
		const windowOf = (sampledAt, completed) => {
			const aggregate = new PeriodAggregate(WINDOW);
			aggregate.add({ threadId: 1, metrics: [{ metric: 'ft', cumulative: true, sampledAt, completed }] });
			return aggregate.windowRows(aggregate.finish(), 0);
		};
		const added = addedUp([windowOf(20, 'newer'), windowOf(15, 'older, arrived later')]);
		assert.strictEqual(added.get('ft').row.completed, 'newer');
	});

	it('gives a period no percentiles when one window refused a report, as folding the reports directly does', () => {
		const good = { metric: 'refused', count: 2, mean: 2, histogram: binValues(Float32Array.of(1, 3), 4) };
		const windows = [good, { ...good, histogram: { total: 1, min: 2, max: 1 } }].map((entry) => {
			const aggregate = new PeriodAggregate(WINDOW);
			aggregate.add({ threadId: 1, metrics: [entry] });
			return aggregate.windowRows(aggregate.finish(), 0);
		});
		assert.ok(windows[1][0].flags & UNBINNED, 'the window marks its refused buckets');
		const directly = new PeriodAggregate(PERIOD);
		directly.add({ threadId: 1, metrics: [good] });
		directly.add({ threadId: 1, metrics: [{ ...good, histogram: { total: 1, min: 2, max: 1 } }] });
		directly.finish();
		const { row, histogram } = addedUp(windows).get('refused');
		assert.strictEqual(directly.actions.get('refused').median, undefined);
		assert.strictEqual(row.median, undefined);
		assert.strictEqual(histogram, undefined);
		assert.strictEqual(row.count, 4);
	});

	it('keeps a window series flags and sample weights through the block codec, and reads a block without them as before', () => {
		const [rows] = windowRowsOf(reportsOf({ windows: [0] }));
		const states = rows.map(({ row, histogram, flags, weights }) => stateFromRow(row, histogram, flags, weights));
		const block = decodeBlock(encodeBlock({ ids: states.map((_, i) => i + 1), states }));
		block.states.forEach((state, index) => {
			assert.strictEqual(state.flags, states[index].flags, rows[index].key);
			for (const [name, measure] of states[index].numbers)
				assert.strictEqual(state.numbers.get(name).weight, measure.weight, `${rows[index].key} ${name}`);
		});
		const summed = rows.find(({ key }) => key === 'callback-c');
		assert.strictEqual(summed.flags, REPORT_ROW | SUMMED);
		assert.strictEqual(rows.find(({ key }) => key === 'memory').flags, REPORT_ROW, 'a gauge is not summed');

		// a period row, which carries no flags, is written as the block was before them
		const periodRow = periodRowState(states[0], PERIOD);
		const before = decodeBlock(encodeBlock({ ids: [1], states: [periodRow] }));
		assert.strictEqual(before.flags, undefined);
		assert.strictEqual(before.states[0].flags, 0);
	});

	it('adds the overflow series of a window by amount, so its windows add up like any other series', () => {
		const windowState = (count, mean) =>
			stateFromRow(
				{ metric: 'm', path: 'x', count, total: count * mean, mean, period: WINDOW },
				undefined,
				REPORT_ROW | SUMMED
			);
		const overflowOf = (...series) => {
			const overflow = newState();
			for (const state of series) mergeSeries(overflow, state, 1);
			return overflow;
		};
		const period = newState();
		addWindow(period, overflowOf(windowState(2, 1), windowState(3, 6)));
		addWindow(period, overflowOf(windowState(5, 2)));
		const row = stateToRow(periodRowState(period, PERIOD), {});
		assert.strictEqual(row.count, 10);
		assert.strictEqual(row.total, 30);
		close(row.mean, 3, 'mean over every observation');
		assert.strictEqual(row.period, PERIOD);
	});

	it('leaves a period of one window as that window', () => {
		const reports = reportsOf({ windows: [0] });
		const [rows] = windowRowsOf(reports);
		const added = addedUp([rows]);
		for (const { key, row } of rows) {
			const { row: single } = added.get(key);
			for (const name in row) {
				if (name === 'period') continue;
				if (typeof row[name] === 'number') close(single[name], row[name], `${key} ${name}`);
				else assert.deepStrictEqual(single[name], row[name], `${key} ${name}`);
			}
		}
	});
});

describe('analytics history finest tier rolled up into tier 1', () => {
	const fs = require('node:fs');
	const os = require('node:os');
	const path = require('node:path');
	const { HistoryStore } = require('#src/resources/analytics/historyStore');
	const { changeAppends, damageFirstBlock } = require('./historyDamage.cjs');

	const TIERS = [
		{ name: 'finest', period: WINDOW, retention: 3600000, finest: true },
		{ name: 'tier-1', period: PERIOD, retention: 3600000 },
		{ name: 'tier-1200', period: 2 * PERIOD, retention: 3600000 },
	];
	let directory;
	const stores = [];
	function openStore() {
		const store = new HistoryStore(directory, TIERS);
		stores.push(store);
		return store;
	}
	beforeEach(() => {
		directory = fs.mkdtempSync(path.join(os.tmpdir(), 'harper-history-windows-'));
	});
	afterEach(() => {
		for (const store of stores.splice(0)) store.close();
		fs.rmSync(directory, { recursive: true, force: true });
	});

	/** Appends `reports`, shifted to `base`, as a cycle appends finest windows: one entry a window, keyed by its start. */
	async function appendWindows(store, reports, base) {
		const shifted = reports.map(({ at, report }) => ({ at: base + at, report }));
		for (const rows of windowRowsOf(shifted)) {
			const start = Math.floor(rows[0].row.time / WINDOW) * WINDOW;
			await store.writeCycle({ rows, min: start });
		}
		return shifted;
	}

	function periodRow(store, tier, key, metric, path) {
		for (const entry of store.entries(tier, key, metric)) {
			if (entry.key !== key) break;
			const block = entry.blocks.get(metric);
			const index = block.ids.findIndex((id) => store.labels(id).path === path);
			return { row: block.row(index, {}), state: block.state(index), rows: block.rows[index] };
		}
	}

	it('stores a window as the period row it is when there is no finest tier, with no window flags or weights', async () => {
		const store = new HistoryStore(directory, TIERS.slice(1));
		stores.push(store);
		const rows = windowRowsOf(reportsOf().map(({ at, report }) => ({ at: at % WINDOW, report })))[0];
		assert.ok(
			rows.some(({ flags }) => flags & SUMMED),
			'the rows carry window flags'
		);
		await store.writeCycle({ rows, min: 60000 });
		const [entry] = [...store.entries(0, 60000, 'utilization')];
		const state = entry.blocks.get('utilization').state(0);
		assert.strictEqual(state.flags, 0);
		assert.strictEqual(state.numbers.get('utilization').weight, 1, 'a per-row mean weighs as one row');
	});

	it('rolls a period of windows up into the row folding its reports directly gives', async () => {
		const store = openStore();
		const base = 60000;
		const reports = await appendWindows(store, reportsOf(), base);
		await store.maintain(0);
		// nothing past the period is appended yet: the writer's word that the period is complete folds it
		assert.strictEqual(await store.rollup(0), 0, 'the gate on a later entry alone waits');
		assert.strictEqual(await store.rollup(0, base + PERIOD), 1);
		const { rows: expected, histograms } = direct(reports);
		const { row, state, rows } = periodRow(store, 1, base, 'db-write', 'a');
		assert.strictEqual(rows, 1, 'one aggregation period, as a tier-1 entry is');
		assert.strictEqual(row.count, expected.get('db-write-a').count);
		assert.strictEqual(row.total, expected.get('db-write-a').total);
		assert.strictEqual(row.period, PERIOD);
		assert.strictEqual(state.flags, 0, 'a period row carries no window flags');
		const duration = periodRow(store, 1, base, 'duration', 'a');
		assert.strictEqual(duration.row.count, expected.get('duration-a-GET').count);
		close(duration.row.mean, expected.get('duration-a-GET').mean, 'mean');
		assert.deepStrictEqual(duration.state.histogram, histograms.get('duration-a-GET'));
		const callback = periodRow(store, 1, base, 'callback', 'c');
		close(callback.row.sometimes, expected.get('callback-c').sometimes, 'a sparse measure');
	});

	it('rolls up tier 1 into tier 2 as before, mean period rows with their count', async () => {
		const store = openStore();
		const base = 120000;
		const first = await appendWindows(store, reportsOf(), base);
		const second = await appendWindows(store, reportsOf({ windows: [1, 4] }), base + PERIOD);
		await appendWindows(store, reportsOf({ windows: [0] }), base + 2 * PERIOD);
		await store.maintain(0);
		assert.strictEqual(await store.rollup(0, base + 3 * PERIOD), 3);
		assert.strictEqual(await store.rollup(1), 1);
		const { row, rows } = periodRow(store, 2, base, 'db-write', 'a');
		assert.strictEqual(rows, 2);
		const total = direct(first).rows.get('db-write-a').count + direct(second).rows.get('db-write-a').count;
		assert.strictEqual(row.count * rows, total, 'the mean period count, times the periods, is the total');
	});

	it('rebuilds a tier-1 entry it cannot decode by adding up its windows again', async () => {
		const store = openStore();
		const base = 240000;
		const first = await appendWindows(store, reportsOf(), base);
		const second = await appendWindows(store, reportsOf({ windows: [2, 3] }), base + PERIOD);
		await store.maintain(0);
		const restore = changeAppends(store, 'tier-1', damageFirstBlock);
		assert.strictEqual(await store.rollup(0, base + PERIOD), 1);
		restore();
		assert.strictEqual(await store.rollup(0, base + 2 * PERIOD), 1);
		await appendWindows(store, reportsOf({ windows: [0] }), base + 2 * PERIOD);
		assert.strictEqual(await store.rollup(0, base + 3 * PERIOD), 1);
		assert.strictEqual(await store.rollup(1), 1);
		const { row, rows } = periodRow(store, 2, base, 'db-write', 'a');
		assert.strictEqual(rows, 2);
		const total = direct(first).rows.get('db-write-a').count + direct(second).rows.get('db-write-a').count;
		assert.strictEqual(row.count * rows, total, 'the damaged period counts what its windows add up to');
	});
});
