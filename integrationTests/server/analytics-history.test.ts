/**
 * harper#5438: with `analytics.history` on, get_analytics, list_metrics and describe_metric read the node's tiered
 * history store, and the part of a window before the store's first record still comes from hdb_analytics, which gets
 * no row once the setting is on. The node runs first with the setting off (table rows only, no store directory),
 * then restarts with it on. A new install that does not set it is a second suite: the store from the first cycle
 * on, then `rollbackVersion` set over a store that already holds records, then `activate_features`. The last suite
 * changes `analytics.aggregatePeriod`, which starts an empty tier 1.
 *
 *   npm run build && npm run test:integration -- "integrationTests/server/analytics-history.test.ts"
 */
import { once } from 'node:events';
import { suite, test, before, after } from 'node:test';
import { ok, strictEqual, deepStrictEqual } from 'node:assert';
import { appendFileSync, existsSync } from 'node:fs';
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
			config: { threads: { count: 1 }, analytics: { aggregatePeriod: 1, history: false } },
		});
		await connect();
		beforeEnable = Date.now() - 1000;
		await record();
		await waitFor(async () => (await analytics({ start_time: beforeEnable })).length >= 2, 'table rows');
		ok(!existsSync(join(ctx.harper.dataRootDir, 'database', '`analytics`')), 'no store while the setting is off');
		await killHarper(ctx);
		// taken before the start, so a table row the restarted node writes in its first second is not counted as earlier
		enabledAt = Date.now();
		await startHarper(ctx, {
			config: { threads: { count: 1 }, analytics: { aggregatePeriod: 1, history: true } },
		});
		await connect();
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

	test('adds no row to hdb_analytics once the setting is on', async () => {
		const search = (conditions: unknown[]) =>
			sendOperation(ctx.harper, {
				operation: 'search_by_conditions',
				database: 'system',
				table: 'hdb_analytics',
				get_attributes: ['id', 'metric'],
				conditions,
			});
		const before = await search([{ search_attribute: 'id', search_type: 'less_than', search_value: [enabledAt] }]);
		ok(before.length >= 2, `${before.length} rows from before the restart`);
		const since = await search([
			{ search_attribute: 'id', search_type: 'greater_than_equal', search_value: [enabledAt] },
		]);
		deepStrictEqual(since, []);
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
	});

	test('serves a wide window, and the part of it before the store from the table', async () => {
		const wide = await analytics({ start_time: Date.now() - 30 * 24 * 3600_000 });
		const before = wide.filter((row) => row.path === 'p' && row.id < enabledAt);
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

suite('analytics history on a node that does not set it', (ctx: ContextWithHarper) => {
	const config = { threads: { count: 1 }, analytics: { aggregatePeriod: 1 } };
	const storeFile = () => join(ctx.harper.dataRootDir, 'database', '`analytics`', 'history', 'CURRENT');

	/** The ids of the probe's rows from `since` on, once there is one. */
	async function recordAndRead(since: number): Promise<number[]> {
		const client = createApiClient(ctx.harper);
		const response = await fetch(`${client.restURL}/HistoryProbe/`, {
			method: 'POST',
			headers: { 'Authorization': client.headers.Authorization as string, 'Content-Type': 'application/json' },
			body: JSON.stringify({ values: VALUES }),
		});
		strictEqual(response.status, 200);
		const deadline = Date.now() + 60_000;
		for (;;) {
			const rows = await read(since);
			if (rows.length) {
				strictEqual(rows[0].count, VALUES.length);
				return rows.map(({ id }) => id);
			}
			ok(Date.now() < deadline, 'the aggregate became readable');
			await sleep(250);
		}
	}
	async function read(since: number): Promise<any[]> {
		const rows = await sendOperation(ctx.harper, { operation: 'get_analytics', metric: METRIC, start_time: since });
		return rows.filter(({ path }: { path: string }) => path === 'p');
	}
	const tableIds = async (since: number): Promise<number[]> =>
		(
			await sendOperation(ctx.harper, {
				operation: 'search_by_conditions',
				database: 'system',
				table: 'hdb_analytics',
				get_attributes: ['id', 'metric'],
				conditions: [{ search_attribute: 'id', search_type: 'greater_than_equal', search_value: [since] }],
			})
		).map(({ id }: { id: [number, unknown] }) => id[0]);
	const historyState = async () =>
		(await sendOperation(ctx.harper, { operation: 'get_status' })).featureActivation.features.find(
			({ name }: { name: string }) => name === 'analyticsHistory'
		).state;
	const customMetrics = (): Promise<string[]> =>
		sendOperation(ctx.harper, { operation: 'list_metrics', metric_types: ['custom'] });
	async function assertCatalogAnswers() {
		const metrics = await customMetrics();
		ok(metrics.includes(METRIC), metrics.join());
		const described = await sendOperation(ctx.harper, { operation: 'describe_metric', metric: METRIC });
		ok(described.attributes.some((attribute: any) => attribute.name === 'p90'));
	}
	let stored: number[];
	let held: number[];
	let heldAt: number;

	before(async () => {
		await setupHarperWithFixture(ctx, FIXTURE_PATH, { config });
	});

	after(async () => {
		await teardownHarper(ctx);
	});

	test('a new install answers all three operations from the store, and hdb_analytics never gets a row', async () => {
		stored = await recordAndRead(1);
		strictEqual(await historyState(), 'active');
		await assertCatalogAnswers();
		ok(existsSync(storeFile()));
		deepStrictEqual(await tableIds(1), []);
	});

	test('rollbackVersion set after that sends the operations to the table: the stored time is empty, not an error', async () => {
		await killHarper(ctx);
		appendFileSync(join(ctx.harper.dataRootDir, 'harper-config.yaml'), "\nrollbackVersion: '5.4'\n");
		heldAt = Date.now();
		await startHarper(ctx, { config });
		strictEqual(await historyState(), 'held');
		deepStrictEqual(await read(1), []);
		ok(!(await customMetrics()).includes(METRIC), 'the catalog of the store does not answer');
		const described = await sendOperation(ctx.harper, { operation: 'describe_metric', metric: METRIC });
		ok(!described.attributes?.some((attribute: any) => attribute.name === 'p90'), 'nor for describe_metric');

		held = await recordAndRead(1);
		ok(held[0] >= heldAt, 'only what was recorded while held');
		const inTable = await tableIds(1);
		ok(inTable.length > 0 && inTable.every((id) => id >= heldAt), 'the table is written again');
		await assertCatalogAnswers();
		ok(existsSync(storeFile()), 'the store is kept');
	});

	test('activate_features brings the stored time back without a restart, and the held time is a gap', async () => {
		const { activated, restartRequired } = await sendOperation(ctx.harper, { operation: 'activate_features' });
		deepStrictEqual(
			activated.map(({ name }: { name: string }) => name),
			['analyticsHistory']
		);
		deepStrictEqual(restartRequired, []);
		const releasedAt = Date.now();
		await recordAndRead(releasedAt);
		const ids = (await read(1)).map(({ id }) => id);
		ok(
			stored.every((id) => ids.includes(id)),
			'the stored rows are back'
		);
		ok(!held.some((id) => ids.includes(id)), 'rows the table took while held are not read');
	});
});

suite('analytics history across a stop (harper#5438)', (ctx: ContextWithHarper) => {
	const config = { threads: { count: 1 }, analytics: { aggregatePeriod: 10, history: true } };
	const WINDOW = 5000;
	const PERIOD = 10000;
	const REPORT_INTERVAL = 1000;

	async function poll<T>(read: () => Promise<T | undefined>, what: string, timeout = 60_000): Promise<T> {
		const deadline = Date.now() + timeout;
		for (;;) {
			const result = await read();
			if (result !== undefined) return result;
			ok(Date.now() < deadline, what);
			await sleep(500);
		}
	}
	/** Tags a report the main thread received, and one only the worker's report at exit carries, inside one window. */
	async function tagInsideOneWindow(metric: string, last: string): Promise<number> {
		await sleep(WINDOW - (Date.now() % WINDOW) + 200);
		const windowStart = Math.floor(Date.now() / WINDOW) * WINDOW;
		await tag(metric, 'reported');
		await sleep(REPORT_INTERVAL + 800);
		await tag(metric, last);
		ok(Date.now() < windowStart + WINDOW, 'the stop starts inside the window');
		return windowStart;
	}
	const shape = (rows: any[]) =>
		rows.map(({ id, path, count, period }) => ({ id, path, count, period })).sort((a, b) => (a.path < b.path ? -1 : 1));

	async function tag(metric: string, path: string) {
		const client = createApiClient(ctx.harper);
		const response = await fetch(`${client.restURL}/HistoryTag/`, {
			method: 'POST',
			headers: { 'Authorization': client.headers.Authorization as string, 'Content-Type': 'application/json' },
			body: JSON.stringify({ metric, path }),
		});
		strictEqual(response.status, 200);
		strictEqual((await response.json()).isMainThread, false, 'recorded on a worker');
	}
	const windowsOf = (metric: string, since: number): Promise<any[]> =>
		sendOperation(ctx.harper, { operation: 'get_analytics', metric, start_time: since, bucket_ms: WINDOW });

	before(async () => {
		await setupHarperWithFixture(ctx, FIXTURE_PATH, { config });
	});

	after(async () => {
		await teardownHarper(ctx);
	});

	test('a clean stop stores the window still open, reported or not, and the next start reads it', async () => {
		const since = Date.now();
		// just after a window starts, so the stop falls inside it and no cycle takes it first
		await sleep(WINDOW - (Date.now() % WINDOW) + 200);
		const windowStart = Math.floor(Date.now() / WINDOW) * WINDOW;
		await tag('history-stop', 'reported');
		// the worker's report reaches the main thread
		await sleep(REPORT_INTERVAL + 800);
		deepStrictEqual(await windowsOf('history-stop', since), [], 'no cycle stored the open window');
		// in the worker's report at exit only
		await tag('history-stop', 'at-stop');
		ok(Date.now() < windowStart + WINDOW, 'the stop starts inside the window');
		await killHarper(ctx);
		await startHarper(ctx, { config });
		const rows = await windowsOf('history-stop', since);
		deepStrictEqual(shape(rows), [
			{ id: windowStart, path: 'at-stop', count: 1, period: WINDOW },
			{ id: windowStart, path: 'reported', count: 1, period: WINDOW },
		]);
		// the next process rolls the period the stop cut up into tier 1, which every read without a shorter bucket_ms has
		const periodStart = Math.floor(windowStart / PERIOD) * PERIOD;
		for (const bucket of [{}, { bucket_ms: PERIOD }]) {
			const periodRows = await poll(async () => {
				const read = await sendOperation(ctx.harper, {
					operation: 'get_analytics',
					metric: 'history-stop',
					start_time: periodStart,
					end_time: periodStart + PERIOD,
					...bucket,
				});
				return read.length === 2 ? read : undefined;
			}, 'the cut period reached tier 1');
			deepStrictEqual(shape(periodRows), [
				{ id: periodStart, path: 'at-stop', count: 1, period: PERIOD },
				{ id: periodStart, path: 'reported', count: 1, period: PERIOD },
			]);
		}
	});

	test('a restart stores what the main thread received of the window still open', async () => {
		// a node that exits on restart, as under a supervisor, takes the restart's own path to it
		await killHarper(ctx);
		await startHarper(ctx, { config, env: { HARPER_EXIT_ON_RESTART: 'true' } });
		const since = Math.floor(Date.now() / WINDOW) * WINDOW;
		const windowStart = await tagInsideOneWindow('history-restart', 'at-restart');
		const exited = once(ctx.harper.process, 'exit', { signal: AbortSignal.timeout(60_000) });
		await Promise.all([exited, sendOperation(ctx.harper, { operation: 'restart' })]);
		await startHarper(ctx, { config });
		// a restart ends the workers without their last report, though an ordinary one may have carried the other tag
		const rows = (await windowsOf('history-restart', since)).filter(({ path }) => path === 'reported');
		deepStrictEqual(shape(rows), [{ id: windowStart, path: 'reported', count: 1, period: WINDOW }]);
	});

	test('a kill loses at most about one window and a report interval, and nothing before', async () => {
		// a row's id is its window's start
		const since = Math.floor(Date.now() / WINDOW) * WINDOW;
		const tagged: { path: string; at: number }[] = [];
		for (let i = 0; i < 40; i++) {
			tagged.push({ path: `k${i}`, at: Date.now() });
			await tag('history-kill', `k${i}`);
			await sleep(250);
		}
		const killedAt = Date.now();
		// the process group: Harper leads its own
		if (process.platform === 'win32') ctx.harper.process.kill('SIGKILL');
		else process.kill(-ctx.harper.process.pid!, 'SIGKILL');
		await killHarper(ctx);
		await startHarper(ctx, { config });
		const stored = new Set((await windowsOf('history-kill', since)).map(({ path }) => path));
		const kept = tagged.findLastIndex(({ path }) => stored.has(path));
		ok(kept >= 0, 'the windows before the kill are stored');
		deepStrictEqual(
			tagged.slice(0, kept + 1).filter(({ path }) => !stored.has(path)),
			[],
			'only the newest are lost'
		);
		const lost = killedAt - tagged[kept].at;
		ok(lost <= WINDOW + REPORT_INTERVAL + 1000, `lost the last ${lost} ms`);
	});
});

suite('analytics history after aggregatePeriod changes', (ctx: ContextWithHarper) => {
	// 6-second buckets in tier 2; the default finest window divides neither period, so each period is written to tier 1
	const configWith = (aggregatePeriod: number) => ({
		threads: { count: 1 },
		analytics: {
			aggregatePeriod,
			history: true,
			historyTiers: [{ retention: '1h' }, { period: 6, retention: '1d' }, { period: 3600, retention: '30d' }],
		},
	});
	const metric = 'history-period';

	async function readUntil(request: Record<string, unknown>, done: (rows: any[]) => boolean, what: string) {
		const deadline = Date.now() + 60_000;
		for (;;) {
			const client = createApiClient(ctx.harper);
			const response = await fetch(`${client.restURL}/HistoryTag/`, {
				method: 'POST',
				headers: { 'Authorization': client.headers.Authorization as string, 'Content-Type': 'application/json' },
				body: JSON.stringify({ metric, path: 'p' }),
			});
			strictEqual(response.status, 200);
			const rows: any[] = await sendOperation(ctx.harper, { operation: 'get_analytics', metric, ...request });
			if (done(rows)) return rows;
			ok(Date.now() < deadline, what);
			await sleep(500);
		}
	}

	before(async () => {
		await setupHarperWithFixture(ctx, FIXTURE_PATH, { config: configWith(1) });
	});

	after(async () => {
		await teardownHarper(ctx);
	});

	test('reads the time before the change from tier 2, and the time after it from the new tier 1', async () => {
		const start = Math.ceil(Date.now() / 6000) * 6000;
		// each bucket is in tier 2 once a later one has begun
		const enough = (found: any[]) => found.length >= 4;
		const before = (await readUntil({ start_time: start, bucket_ms: 6000 }, enough, 'four buckets')).slice(0, 2);
		await killHarper(ctx);
		await startHarper(ctx, { config: configWith(2) });
		const rows = await readUntil(
			{ start_time: start },
			(found) => found.some((row) => row.period === 2000 && !row.bucketRows),
			'a row of the new period'
		);
		const shape = ({ id, count, bucketRows }: any) => ({ id, count, bucketRows });
		deepStrictEqual(rows.slice(0, 2).map(shape), before.map(shape));
		const ids = rows.map(({ id }) => id);
		deepStrictEqual(
			ids,
			[...new Set(ids)].sort((a, b) => a - b)
		);
	});
});
