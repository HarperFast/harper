'use strict';

const { ensureSystemTables } = require('../../testUtils');
const assert = require('node:assert/strict');
const { databases } = require('#src/resources/databases');
const { server } = require('#src/server/Server');
const { stableNodeId } = require('#src/resources/analytics/hostnames');
const { getOp } = require('#src/resources/analytics/read');

const HOUR = 3600000;
// far below any live analytics row, so only the seeded rows fall in these windows
const BASE = 1000 * HOUR;
const METRIC = 'bucketed-read-size';

async function collect(result) {
	const rows = [];
	for await (const row of result) rows.push(row);
	return rows;
}

describe('get_analytics bucket_ms over stored rows', function () {
	let localNode;
	const otherNode = 12345;

	before(async function () {
		this.timeout(60000);
		await ensureSystemTables();
		server.hostname ||= 'bucketed-read-test';
		localNode = stableNodeId(server.hostname);
		const analyticsTable = databases.system.hdb_analytics;
		const writes = [];
		// one row a minute for two hours: two databases on this node, one on another node
		for (let minute = 0; minute < 120; minute++) {
			const time = BASE + minute * 60000;
			const size = minute < 60 ? 10 : 20;
			writes.push(analyticsTable.put([time, localNode], { metric: METRIC, database: 'a', size, period: 60000 }));
			writes.push(
				analyticsTable.put([time + 1, localNode], { metric: METRIC, database: 'b', size: size * 2, period: 60000 })
			);
			writes.push(
				analyticsTable.put([time + 2, otherNode], { metric: METRIC, database: 'a', size: size * 3, period: 60000 })
			);
		}
		await Promise.all(writes);
	});

	const window = { metric: METRIC, start_time: BASE, end_time: BASE + 2 * HOUR };

	it('returns one row per bucket, node and series in place of every stored row', async function () {
		const raw = await collect(await getOp(window));
		assert.equal(raw.length, 360);

		const rows = await collect(await getOp({ ...window, bucket_ms: HOUR, get_attributes: ['size'] }));

		assert.deepEqual(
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
		for (const row of rows) assert.deepEqual(Object.keys(row).sort(), ['bucketRows', 'id', 'size']);
	});

	it('resolves the node of each bucketed row', async function () {
		const rows = await collect(await getOp({ ...window, bucket_ms: 2 * HOUR, get_attributes: ['node', 'size'] }));

		assert.deepEqual(
			rows.map((row) => [row.node, row.size]),
			[
				[server.hostname, 15],
				[server.hostname, 30],
				[otherNode, 45],
			]
		);
	});

	it('folds a bucket once when an `or` scan returns it out of time order', async function () {
		const range = (start, end) => ({ attribute: 'id', comparator: 'between', value: [start, end] });
		const request = {
			metric: METRIC,
			start_time: BASE,
			get_attributes: ['size'],
			conditions: [
				{
					operator: 'or',
					conditions: [
						range(BASE, BASE + 10 * 60000),
						range(BASE + HOUR, BASE + 2 * HOUR),
						range(BASE + 30 * 60000, BASE + 40 * 60000),
					],
				},
			],
		};
		const raw = await collect(await getOp(request));
		assert.ok(
			raw.some((row, index) => index > 0 && row.id < raw[index - 1].id),
			'the scan returns rows out of time order'
		);

		// open-ended, so every bucket is held; with an end the window leads in time order and they stream
		for (const end_time of [undefined, BASE + 2 * HOUR]) {
			const rows = await collect(await getOp({ ...request, end_time, bucket_ms: HOUR }));

			const keys = rows.map((row) => `${row.id}:${row.size}`);
			assert.equal(new Set(keys).size, keys.length, `one row per bucket and series: ${keys}`);
			assert.equal(
				rows.reduce((total, row) => total + row.bucketRows, 0),
				raw.length
			);
		}
	});
});
