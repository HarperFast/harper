/**
 * harper#5438: with `analytics.history` on, get_analytics, list_metrics and describe_metric read the node's tiered
 * history store, and the part of a window before the store's first record still comes from hdb_analytics. The node
 * runs first with the setting off (table rows only, no store directory), then restarts with it on.
 *
 *   npm run build && npm run test:integration -- "integrationTests/server/analytics-history.test.ts"
 */
import { suite, test, before, after } from 'node:test';
import { ok, strictEqual, deepStrictEqual } from 'node:assert';
import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import {
	setupHarperWithFixture,
	killHarper,
	startHarper,
	teardownHarper,
	sendOperation,
	type ContextWithHarper,
} from '@harperfast/integration-testing';
// @ts-expect-error utils/client.mjs has no type declarations; runtime resolves fine
import { createApiClient } from '../apiTests/utils/client.mjs';

const FIXTURE_PATH = resolve(import.meta.dirname, 'analytics-history');
const METRIC = 'history-probe';
// identical for every recording round, so every period's percentiles are known
const VALUES = Array.from({ length: 40 }, (_, i) => 1 + i);

suite('analytics history store (harper#5438)', (ctx: ContextWithHarper) => {
	let restBase = '';
	let authorization = '';
	let beforeEnable = 0;
	let enabledAt = 0;

	async function waitFor<T>(condition: () => Promise<T>, what: string, timeout = 60_000): Promise<T> {
		const deadline = Date.now() + timeout;
		for (;;) {
			const result = await condition();
			if (result) return result;
			if (Date.now() > deadline) throw new Error(`Timed out after ${timeout}ms waiting for ${what}`);
			await sleep(250);
		}
	}

	async function record() {
		const response = await fetch(`${restBase}/HistoryProbe/`, {
			method: 'POST',
			headers: { 'Authorization': authorization, 'Content-Type': 'application/json' },
			body: JSON.stringify({ values: VALUES }),
		});
		strictEqual(response.status, 200);
		const body = await response.json();
		strictEqual(body.isMainThread, false, 'recorded on a worker');
	}

	function analytics(request: Record<string, unknown>): Promise<any[]> {
		return sendOperation(ctx.harper, { operation: 'get_analytics', metric: METRIC, ...request });
	}

	function storePath() {
		return join(ctx.harper.dataRootDir, 'database', '`analytics`', 'history');
	}

	async function connect() {
		const client = createApiClient(ctx.harper);
		restBase = client.restURL;
		authorization = client.headers.Authorization as string;
	}

	before(async () => {
		await setupHarperWithFixture(ctx, FIXTURE_PATH, {
			config: { threads: { count: 1 }, analytics: { aggregatePeriod: 1 } },
		});
		await connect();
		beforeEnable = Date.now() - 1000;
		await record();
		await waitFor(async () => (await analytics({ start_time: beforeEnable })).length >= 2, 'table rows');
		ok(!existsSync(join(ctx.harper.dataRootDir, 'database', '`analytics`')), 'no store while the setting is off');
		await killHarper(ctx);
		await startHarper(ctx, {
			config: { threads: { count: 1 }, analytics: { aggregatePeriod: 1, history: true } },
		});
		await connect();
		enabledAt = Date.now();
		await record();
		await waitFor(
			async () => (await analytics({ start_time: enabledAt })).some((row) => row.path === 'p'),
			'rows after the restart'
		);
	});

	after(async () => {
		await teardownHarper(ctx);
	});

	test('opens the store under the storage root once the setting is on', () => {
		ok(existsSync(join(storePath(), 'CURRENT')), storePath());
	});

	test('returns flat rows of the same shape as the table did, from the store', async () => {
		const fromTable = (await analytics({ start_time: beforeEnable, end_time: enabledAt - 1 })).filter(
			(row) => row.path === 'p'
		);
		const fromStore = await analytics({ start_time: enabledAt });
		const paths = fromStore.filter((row) => row.path === 'p' || row.path === 'q');
		ok(paths.length >= 2, `${paths.length} rows`);
		const row = paths.find((candidate) => candidate.path === 'p');
		deepStrictEqual(Object.keys(row).sort(), Object.keys(fromTable[0]).sort());
		for (const attribute of Object.keys(row)) {
			ok(row[attribute] === null || typeof row[attribute] !== 'object', `${attribute} is a flat scalar`);
		}
		strictEqual(row.count, VALUES.length);
		strictEqual(row.mean, VALUES.reduce((sum, value) => sum + value, 0) / VALUES.length);
		// a store entry holds a whole cycle, so the two paths of one cycle share the entry's id; table rows do not
		const byId = new Map<number, string[]>();
		for (const candidate of paths) byId.set(candidate.id, [...(byId.get(candidate.id) ?? []), candidate.path]);
		ok(
			[...byId.values()].some((sharing) => sharing.includes('p') && sharing.includes('q')),
			'rows came from a store entry'
		);
	});

	test("reads a worker's bucket counts as percentiles within 2.17% of the recorded values, from both sources", async () => {
		const rank = (fraction: number) => VALUES[Math.max(1, Math.ceil(fraction * VALUES.length)) - 1];
		const fromTable = (await analytics({ start_time: beforeEnable, end_time: enabledAt - 1 })).find(
			(row) => row.path === 'p'
		);
		const fromStore = (await analytics({ start_time: enabledAt })).find((row) => row.path === 'p');
		for (const row of [fromTable, fromStore]) {
			for (const [name, fraction] of [
				['p10', 0.1],
				['median', 0.5],
				['p90', 0.9],
				['p95', 0.95],
				['p99', 0.99],
			] as const) {
				ok(Math.abs(row[name] / rank(fraction) - 1) <= 0.0217, `${name} ${row[name]} against ${rank(fraction)}`);
			}
			strictEqual(row.p1, VALUES[0], 'the smallest value, exactly');
			strictEqual(row.p999, VALUES[VALUES.length - 1], 'the largest value, exactly');
		}
		const raw: any[] = await sendOperation(ctx.harper, {
			operation: 'search_by_conditions',
			database: 'system',
			table: 'hdb_raw_analytics',
			conditions: [{ search_attribute: 'id', search_type: 'between', search_value: [enabledAt, Date.now() + 60_000] }],
		});
		const reported = raw
			.flatMap((report) => report.sampled ?? [])
			.find((entry) => entry.metric === METRIC && entry.path === 'p');
		ok(reported, 'the probe is in a raw report');
		const { histogram } = reported;
		strictEqual(histogram.min, VALUES[0]);
		strictEqual(histogram.max, VALUES[VALUES.length - 1]);
		strictEqual(
			histogram.total,
			VALUES.reduce((sum, value) => sum + value, 0)
		);
		const counted = histogram.buckets.flatMap((run: number[]) => run.slice(1)).reduce((sum, count) => sum + count, 0);
		strictEqual(counted, VALUES.length, 'every value is in a bucket');
		ok(!raw.some((report) => report.metrics.some((entry: any) => entry.histogram)), 'no sampled entry in metrics');
	});

	test('serves a wide window, and the part of it before the store from the table', async () => {
		const wide = await analytics({ start_time: Date.now() - 30 * 24 * 3600_000 });
		const before = wide.filter((row) => row.path === 'p' && row.id < enabledAt - 1000);
		const after = wide.filter((row) => row.path === 'p' && row.id >= enabledAt);
		ok(before.length >= 1, 'rows from before the store existed');
		ok(after.length >= 1, 'rows from the store');
		const ids = wide.map((row) => row.id);
		deepStrictEqual(
			ids,
			[...ids].sort((a, b) => a - b),
			'in time order'
		);
	});

	test('buckets rows from both sources with bucket_ms', async () => {
		const start = Math.floor(beforeEnable / 3600_000) * 3600_000;
		const rows = (await analytics({ start_time: start, bucket_ms: 3600_000 })).filter((row) => row.path === 'p');
		ok(rows.length >= 1 && rows.length <= 2, `${rows.length} hourly rows`);
		for (const row of rows) {
			strictEqual(row.id % 3600_000, 0);
			ok(row.bucketRows >= 1);
			strictEqual(row.count, VALUES.length);
		}
	});

	test('answers get_analytics asked of a worker from the main thread', async () => {
		const response = await fetch(`${restBase}/HistoryRead/`, {
			method: 'POST',
			headers: { 'Authorization': authorization, 'Content-Type': 'application/json' },
			body: JSON.stringify({ metric: METRIC, start_time: enabledAt }),
		});
		strictEqual(response.status, 200);
		const body = await response.json();
		strictEqual(body.isMainThread, false);
		const direct = await analytics({ start_time: enabledAt });
		const shared = body.rows.filter((row: any) =>
			direct.some((other) => other.id === row.id && other.path === row.path)
		);
		ok(
			shared.some((row: any) => row.path === 'p'),
			`the worker got the probe rows: ${JSON.stringify(body.rows).slice(0, 300)}`
		);
		for (const row of shared) {
			deepStrictEqual(
				row,
				direct.find((other) => other.id === row.id && other.path === row.path)
			);
		}
	});

	test('lists and describes the metric from the catalog', async () => {
		const metrics = await sendOperation(ctx.harper, { operation: 'list_metrics', metric_types: ['custom'] });
		ok(metrics.includes(METRIC), metrics.join());
		const described = await sendOperation(ctx.harper, { operation: 'describe_metric', metric: METRIC });
		const names = described.attributes.map((attribute: any) => attribute.name);
		for (const name of ['node', 'id', 'metric', 'path', 'count', 'mean', 'p90', 'period', 'time'])
			ok(names.includes(name), `${name} in ${names.join()}`);
	});
});
