'use strict';

const { ensureSystemTables } = require('../../testUtils');
const assert = require('node:assert');
const { get: envGet, setProperty } = require('#src/utility/environment/environmentManager');
const { CONFIG_PARAMS } = require('#src/utility/hdbTerms');
const { databases } = require('#src/resources/databases');
const { server } = require('#src/server/Server');
const { stableNodeId } = require('#src/resources/analytics/hostnames');
const { getOp, get } = require('#src/resources/analytics/read');

const HOUR = 3600000;
const DAY = 24 * HOUR;
// inside aggregate retention, so a cleanup tick cannot remove the seeded rows mid-test
const BASE = Math.floor((Date.now() - 30 * DAY) / DAY) * DAY;
const SIZE = 'bucketed-read-size';
const DURATION = 'bucketed-read-duration';
const FULLTEXT = 'bucketed-read-fulltext';
const SUCCESS = 'bucketed-read-success';

async function collect(result) {
	const rows = [];
	for await (const row of result) rows.push(row);
	return rows;
}

describe('get_analytics bucket_ms over stored rows', function () {
	let localNode;
	const otherNode = 12345;
	const savedHistory = envGet(CONFIG_PARAMS.ANALYTICS_HISTORY);

	after(() => setProperty(CONFIG_PARAMS.ANALYTICS_HISTORY, savedHistory));

	before(async function () {
		this.timeout(60000);
		await ensureSystemTables();
		// table rows only, in the table's own scan order
		setProperty(CONFIG_PARAMS.ANALYTICS_HISTORY, false);
		server.hostname ||= 'bucketed-read-test';
		localNode = stableNodeId(server.hostname);
		const analyticsTable = databases.system.hdb_analytics;
		const writes = [];
		for (let minute = 0; minute < 120; minute++) {
			const time = BASE + minute * 60000;
			const size = minute < 60 ? 10 : 20;
			const bytesWritten = minute % 2 ? 300 : 100;
			writes.push(
				analyticsTable.put([time, localNode], { metric: SIZE, database: 'a', size, bytesWritten, period: 60000 })
			);
			writes.push(analyticsTable.put([time + 1, localNode], { metric: SIZE, database: 'b', size: size * 2 }));
			writes.push(analyticsTable.put([time + 2, otherNode], { metric: SIZE, database: 'a', size: size * 3 }));
		}
		writes.push(
			analyticsTable.put([BASE + 10, localNode], {
				metric: DURATION,
				path: 'p',
				count: 10,
				mean: 0,
				p90: 0,
				total: 5,
				ratio: 0.5,
				maxDepth: 3,
				time: BASE + 10,
			}),
			analyticsTable.put([BASE + 11, localNode], {
				metric: DURATION,
				path: 'p',
				count: 90,
				mean: 100,
				p90: 200,
				total: 0,
				ratio: 0,
				maxDepth: 1,
				time: BASE + 11,
			}),
			analyticsTable.put([BASE + 20, localNode], {
				metric: FULLTEXT,
				path: 'idx',
				series: 's',
				cumulative: true,
				completed: '9007199254740993',
				droppedGauge: '7',
				activeHandles: 4,
			}),
			// a period with a single sample is stored without a ratio
			analyticsTable.put([BASE + 30, localNode], { metric: SUCCESS, count: 10, total: 10 }),
			analyticsTable.put([BASE + 31, localNode], { metric: SUCCESS, count: 100, total: 0, ratio: 0 }),
			analyticsTable.put([BASE + 25, localNode], {
				metric: FULLTEXT,
				path: 'idx',
				series: 's',
				cumulative: true,
				completed: '9007199254740997',
				activeHandles: 2,
			})
		);
		await Promise.all(writes);
	});

	const window = { metric: SIZE, start_time: BASE, end_time: BASE + 2 * HOUR };

	it('returns one mean row per bucket, node and series in place of every stored row', async function () {
		const raw = await collect(await getOp(window));
		assert.strictEqual(raw.length, 360);

		const rows = await collect(await getOp({ ...window, bucket_ms: HOUR, get_attributes: ['size'] }));

		assert.deepStrictEqual(
			rows.map((row) => [row.id, row.size, row.bucketRows]),
			[
				[BASE, 10, 60],
				[BASE, 20, 60],
				[BASE, 30, 60],
				[BASE + HOUR, 20, 60],
				[BASE + HOUR, 40, 60],
				[BASE + HOUR, 60, 60],
			]
		);
		for (const row of rows) assert.deepStrictEqual(Object.keys(row).sort(), ['bucketRows', 'id', 'size']);
	});

	it('keeps a per-period counter at its rate against period, with the bucket total recoverable', async function () {
		const rows = await collect(await getOp({ ...window, bucket_ms: HOUR }));
		const [row] = rows.filter((candidate) => candidate.period !== undefined);

		assert.strictEqual(row.bytesWritten / row.period, (100 + 300) / 2 / 60000);
		assert.strictEqual(row.bytesWritten * row.bucketRows, 30 * 100 + 30 * 300);
	});

	it('returns every attribute for get_attributes ["*"], node included, without touching the caller\'s list', async function () {
		const getAttributes = Object.freeze(['*']);
		for (const bucketing of [{ bucket_ms: HOUR }, {}]) {
			const [row] = await collect(await getOp({ ...window, ...bucketing, get_attributes: getAttributes }));

			assert.strictEqual(row.metric, SIZE);
			assert.strictEqual(row.database, 'a');
			assert.strictEqual(row.size, 10);
			assert.strictEqual(row.node, server.hostname);
		}
		assert.deepStrictEqual(getAttributes, ['*']);
	});

	it('resolves the node of each bucketed row', async function () {
		const rows = await collect(await getOp({ ...window, bucket_ms: 2 * HOUR, get_attributes: ['node', 'size'] }));

		assert.deepStrictEqual(
			rows.map((row) => [row.node, row.size]),
			[
				[server.hostname, 15],
				[server.hostname, 30],
				[otherNode, 45],
			]
		);
	});

	it('weights per-observation statistics by count and takes peaks', async function () {
		const [row] = await collect(
			await getOp({ metric: DURATION, start_time: BASE, end_time: BASE + HOUR, bucket_ms: HOUR })
		);

		assert.strictEqual(row.count, 50);
		assert.strictEqual(row.mean, 90);
		assert.strictEqual(row.p90, 180);
		assert.strictEqual(row.total, 2.5);
		assert.strictEqual(row.ratio, 5 / 100);
		assert.strictEqual(row.maxDepth, 3);
		assert.strictEqual(row.time, BASE + 11);
		assert.strictEqual(row.bucketRows, 2);
	});

	it('returns the newest row of a cumulative series unchanged', async function () {
		const [row] = await collect(
			await getOp({ metric: FULLTEXT, start_time: BASE, end_time: BASE + HOUR, bucket_ms: HOUR })
		);

		assert.strictEqual(row.completed, '9007199254740997');
		assert.strictEqual(row.activeHandles, 2);
		assert.strictEqual('droppedGauge' in row, false);
		assert.strictEqual(row.bucketRows, 2);
	});

	it('takes ratio as total over count, including periods stored without one', async function () {
		const [row] = await collect(
			await getOp({
				metric: SUCCESS,
				start_time: BASE,
				end_time: BASE + HOUR,
				bucket_ms: HOUR,
				get_attributes: ['ratio'],
			})
		);

		assert.deepStrictEqual(row, { id: BASE, ratio: 10 / 110, bucketRows: 2 });
	});

	it('reads to the newest row without end_time, and ignores coalesce_time', async function () {
		const rows = await collect(
			await getOp({ metric: DURATION, start_time: BASE, bucket_ms: HOUR, coalesce_time: true })
		);

		assert.deepStrictEqual(
			rows.map((row) => [row.id, row.bucketRows]),
			[[BASE, 2]]
		);
	});

	it('folds a bucket once when an `or` scan returns it out of time order', async function () {
		const range = (start, end) => ({ attribute: 'id', comparator: 'between', value: [start, end] });
		const conditions = [
			{
				operator: 'or',
				conditions: [
					range(BASE, BASE + 10 * 60000),
					range(BASE + HOUR, BASE + 2 * HOUR),
					range(BASE + 30 * 60000, BASE + 40 * 60000),
				],
			},
		];
		const raw = await collect(await get(SIZE, { getAttributes: ['size'], additionalConditions: conditions }));
		assert.ok(
			raw.some((row, index) => index > 0 && row.id < raw[index - 1].id),
			'the scan returns rows out of time order'
		);

		for (const opts of [{}, { startTime: BASE, endTime: BASE + 2 * HOUR }]) {
			const rows = await collect(
				await get(SIZE, { ...opts, bucketMs: HOUR, getAttributes: ['size'], additionalConditions: conditions })
			);

			const keys = rows.map((row) => `${row.id}:${row.size}`);
			assert.strictEqual(new Set(keys).size, keys.length, `one row per bucket and series: ${keys}`);
			assert.strictEqual(
				rows.reduce((total, row) => total + row.bucketRows, 0),
				raw.length
			);
		}
	});
});
