'use strict';

const { expect } = require('chai');
const assert = require('node:assert/strict');
const { describe, it } = require('mocha');
const sinon = require('sinon');
const { METRIC } = require('#js/resources/analytics/metadata');
const { getOp, listMetrics, describeMetric /* collectDistinctValues */ } = require('#src/resources/analytics/read');
const { getThisNodeName } = require('#src/server/nodeName');
const hostnames = require('#src/resources/analytics/hostnames');

// Mimics the Harper search iterable: array-like with a lazy async `.map`, which is
// what resources/analytics/read.ts `get()` consumes.
function mockSearchIterable(items) {
	return {
		[Symbol.asyncIterator]: async function* () {
			for (const item of items) yield item;
		},
		map(fn) {
			return {
				[Symbol.asyncIterator]: async function* () {
					for (const item of items) yield await fn(item);
				},
			};
		},
	};
}

async function collect(result) {
	const out = [];
	for await (const item of result) out.push(item);
	return out;
}

describe('listMetrics', () => {
	let searchStub;
	let mockAsyncIterable;

	beforeEach(() => {
		mockAsyncIterable = {
			[Symbol.asyncIterator]: async function* () {},
		};

		global.databases = {
			system: {
				hdb_analytics: {
					search: sinon.stub().returns(mockAsyncIterable),
				},
			},
		};

		// Keep a reference to the search stub for easier manipulation in tests
		searchStub = global.databases.system.hdb_analytics.search;
	});

	afterEach(() => {
		sinon.restore();
		delete global.databases;
	});

	it('should return built-in metrics by default', async () => {
		const result = await listMetrics();

		const expectedBuiltins = Object.values(METRIC);
		expect(result).to.deep.equal(expectedBuiltins);

		// Verify the search was not called since we only requested built-in metrics
		expect(searchStub.called).to.be.false;
	});

	it('should return built-in metrics when explicitly requested', async () => {
		const result = await listMetrics(['builtin']);

		const expectedBuiltins = Object.values(METRIC);
		expect(result).to.deep.equal(expectedBuiltins);

		// Verify the search was not called since we only requested built-in metrics
		expect(searchStub.called).to.be.false;
	});

	it('should return only custom metrics when only custom type is requested', async () => {
		const customMetrics = ['custom-metric-1', 'custom-metric-2'];
		mockAsyncIterable[Symbol.asyncIterator] = async function* () {
			for (const metric of customMetrics) {
				yield { metric };
			}
		};

		const result = await listMetrics(['custom']);

		// Verify custom metrics are returned and no built-ins
		expect(result).to.deep.equal(customMetrics);

		// Verify the search was called with correct parameters
		expect(searchStub.calledOnce).to.be.true;
		const searchParams = searchStub.firstCall.args[0];
		expect(searchParams.select).to.deep.equal(['metric']);
		// will have time window cutoff condition too, so one more than builtin metrics length
		expect(searchParams.conditions.length).to.equal(Object.keys(METRIC).length + 1);

		// Each condition after the first should be a 'not_equal' to a built-in metric
		const builtins = Object.values(METRIC);
		searchParams.conditions.slice(1).forEach((condition) => {
			expect(condition.attribute).to.equal('metric');
			expect(condition.comparator).to.equal('not_equal');
			expect(builtins).to.include(condition.value);
		});
	});

	it('should return both built-in and custom metrics when both types are requested', async () => {
		const customMetrics = ['custom-metric-1', 'custom-metric-2'];
		mockAsyncIterable[Symbol.asyncIterator] = async function* () {
			for (const metric of customMetrics) {
				yield { metric };
			}
		};

		const result = await listMetrics(['builtin', 'custom']);

		// Verify both built-in and custom metrics are returned
		const expectedBuiltins = Object.values(METRIC);
		const expected = [...expectedBuiltins, ...customMetrics];
		expect(result).to.have.members(expected);

		// Verify the search was called
		expect(searchStub.calledOnce).to.be.true;
	});

	it('should handle empty search results for custom metrics', async () => {
		mockAsyncIterable[Symbol.asyncIterator] = async function* () {
			// yield nothing
		};

		const result = await listMetrics(['builtin', 'custom']);

		// Verify only built-in metrics are returned
		const expectedBuiltins = Object.values(METRIC);
		expect(result).to.deep.equal(expectedBuiltins);

		// Verify the search was called
		expect(searchStub.calledOnce).to.be.true;
	});

	it('should deduplicate custom metrics', async () => {
		mockAsyncIterable[Symbol.asyncIterator] = async function* () {
			yield { metric: 'custom-metric-1' };
			yield { metric: 'custom-metric-1' }; // Duplicate
			yield { metric: 'custom-metric-2' };
		};

		const result = await listMetrics(['custom']);

		// Verify duplicates are removed
		expect(result).to.deep.equal(['custom-metric-1', 'custom-metric-2']);

		// Verify the search was called
		expect(searchStub.calledOnce).to.be.true;
	});

	it('should set a default custom metric time window of one week', async () => {
		const weekAgo = Date.now() - 1000 * 60 * 60 * 24 * 7;
		await listMetrics(['custom']);
		const firstCondition = searchStub.firstCall.args[0].conditions[0];
		expect(firstCondition.attribute).to.be.equal('id');
		expect(firstCondition.comparator).to.be.equal('greater_than');
		expect(firstCondition.value).to.be.approximately(weekAgo, 1000);
	});

	it('should use the given metric time window when provided', async () => {
		const twoDays = 1000 * 60 * 60 * 24 * 2;
		await listMetrics(['custom'], twoDays);
		const firstCondition = searchStub.firstCall.args[0].conditions[0];
		expect(firstCondition.attribute).to.be.equal('id');
		expect(firstCondition.comparator).to.be.equal('greater_than');
		expect(firstCondition.value).to.be.approximately(Date.now() - twoDays, 1000);
	});

	it('should return empty array when no metric types are requested', async () => {
		const result = await listMetrics([]);

		expect(result).to.be.an('array').that.is.empty;
		expect(searchStub.called).to.be.false;
	});

	it('should handle database search errors', async () => {
		// Make the search throw an error
		searchStub.throws(new Error('Database error'));

		try {
			await listMetrics(['custom']);
			// Should not reach here
			expect.fail('Expected an error to be thrown');
		} catch (error) {
			expect(error.message).to.equal('Database error');
		}
	});

	it('should handle invalid metric type gracefully', async () => {
		// @ts-expect-error - intentionally passing invalid type for test
		const result = await listMetrics(['invalid-type']);

		// Should return an empty array since no valid types were requested
		expect(result).to.be.an('array').that.is.empty;
		expect(searchStub.called).to.be.false;
	});

	it('should build correct conditions for searching custom metrics', async () => {
		await listMetrics(['custom']);

		// Verify the search conditions
		const searchParams = searchStub.firstCall.args[0];
		const builtins = Object.values(METRIC);

		// Should have one condition per built-in metric
		expect(searchParams.conditions.length).to.equal(builtins.length + 1);

		// Should set a time window cutoff as the first condition
		expect(searchParams.conditions[0].attribute).to.equal('id');
		expect(searchParams.conditions[0].comparator).to.equal('greater_than');
		expect(searchParams.conditions[0].value).to.be.lessThan(Date.now());

		// Each condition should be checking "not equal" to a built-in metric
		for (let i = 0; i < builtins.length; i++) {
			expect(searchParams.conditions[i + 1]).to.deep.equal({
				attribute: 'metric',
				comparator: 'not_equal',
				value: builtins[i],
			});
		}
	});
});

describe('describeMetric', () => {
	// Mock data and stubs
	let mockSearchResults;
	let searchStub;
	let mockAsyncIterable;

	beforeEach(() => {
		// Create a default mock result
		mockSearchResults = {
			id: [1234567890, 1],
			metric: 'test-metric',
			path: '/api/test',
			method: 'GET',
			type: 'rest',
			value: 100,
			count: 5,
		};

		// Mock async iterable for the search results
		mockAsyncIterable = {
			[Symbol.asyncIterator]: async function* () {
				yield mockSearchResults;
			},
		};

		// Setup global databases object with stub method
		global.databases = {
			system: {
				hdb_analytics: {
					search: sinon.stub().returns(mockAsyncIterable),
				},
			},
		};

		// Keep a reference to the search stub for easier manipulation in tests
		searchStub = global.databases.system.hdb_analytics.search;
	});

	afterEach(() => {
		sinon.restore();
		delete global.databases;
	});

	it('should return empty object when no metrics are found', async () => {
		// Override the mock async iterable to yield no results
		mockAsyncIterable[Symbol.asyncIterator] = async function* () {
			// yield nothing
		};

		const result = await describeMetric('non-existent-metric');

		expect(result).to.deep.equal({});
		expect(searchStub.calledOnce).to.be.true;

		// Verify search was called with correct parameters
		const searchParams = searchStub.firstCall.args[0];
		expect(searchParams.conditions).to.have.lengthOf(1);
		expect(searchParams.conditions[0]).to.deep.equal({
			attribute: 'metric',
			comparator: 'equals',
			value: 'non-existent-metric',
		});
		expect(searchParams.sort).to.deep.equal({
			attribute: 'id',
			descending: true,
		});
	});

	it('should return metric attributes when metric is found', async () => {
		const result = await describeMetric('test-metric');

		expect(result).to.have.property('attributes');
		expect(result.attributes).to.deep.include.members([
			{ name: 'node', type: 'string' },
			{ name: 'id', type: 'object' },
			{ name: 'metric', type: 'string' },
			{ name: 'path', type: 'string' },
			{ name: 'method', type: 'string' },
			{ name: 'type', type: 'string' },
			{ name: 'value', type: 'number' },
			{ name: 'count', type: 'number' },
		]);
		expect(searchStub.calledOnce).to.be.true;
	});

	it('should handle errors in the search operation', async () => {
		searchStub.throws(new Error('Database error'));

		try {
			await describeMetric('test-metric');
			// Should not reach here
			expect.fail('Expected an error to be thrown');
		} catch (error) {
			expect(error.message).to.equal('Database error');
		}
	});
});

describe('getOp (replicated fan-out)', () => {
	let searchStub;
	let sendOperationStub;
	let originalServer;
	let originalDatabases;

	beforeEach(() => {
		// `server` and `databases` are process-wide globals established at module load;
		// stash and restore them rather than deleting so later test files still see them.
		originalServer = global.server;
		originalDatabases = global.databases;

		searchStub = sinon.stub().returns(mockSearchIterable([]));
		// `replicate === false` => analytics are NOT replicated by the DB layer, so the
		// fan-out is needed (and enabled). The skip case is covered explicitly below.
		global.databases = { system: { hdb_analytics: { search: searchStub, replicate: false } } };

		sendOperationStub = sinon.stub();
		global.server = {
			hostname: 'local-host',
			nodes: [],
			replication: { sendOperationToNode: sendOperationStub },
		};
	});

	afterEach(() => {
		sinon.restore();
		global.server = originalServer;
		global.databases = originalDatabases;
	});

	it('merges metrics from every peer node into one flat result set', async () => {
		global.server.nodes = [{ name: 'peer-a' }, { name: 'peer-b' }];
		sendOperationStub
			.withArgs(sinon.match({ name: 'peer-a' }))
			.resolves({ results: [{ id: 1, metric: 'm', node: 'peer-a' }] });
		sendOperationStub
			.withArgs(sinon.match({ name: 'peer-b' }))
			.resolves({ results: [{ id: 2, metric: 'm', node: 'peer-b' }] });

		const result = await collect(await getOp({ operation: 'get_analytics', metric: 'm', replicated: true }));

		expect(result).to.deep.equal([
			{ id: 1, metric: 'm', node: 'peer-a' },
			{ id: 2, metric: 'm', node: 'peer-b' },
		]);
		expect(sendOperationStub.calledTwice).to.be.true;
	});

	it('forwards the query to peers with `replicated` cleared (no recursive fan-out)', async () => {
		global.server.nodes = [{ name: 'peer-a' }];
		sendOperationStub.resolves({ results: [] });

		await collect(await getOp({ operation: 'get_analytics', metric: 'm', replicated: true }));

		const forwarded = sendOperationStub.firstCall.args[1];
		expect(forwarded.replicated).to.equal(false);
		expect(forwarded.metric).to.equal('m');
	});

	it('skips the local node when fanning out', async () => {
		const thisNode = getThisNodeName();
		global.server.nodes = [{ name: thisNode }, { name: 'peer-x' }];
		sendOperationStub.resolves({ results: [] });

		await collect(await getOp({ metric: 'm', replicated: true }));

		expect(sendOperationStub.calledOnce).to.be.true;
		expect(sendOperationStub.firstCall.args[0]).to.deep.equal({ name: 'peer-x' });
	});

	it('omits a peer that errors and still returns the others (best-effort)', async () => {
		global.server.nodes = [{ name: 'peer-good' }, { name: 'peer-bad' }];
		sendOperationStub
			.withArgs(sinon.match({ name: 'peer-good' }))
			.resolves({ results: [{ id: 1, metric: 'm', node: 'peer-good' }] });
		sendOperationStub.withArgs(sinon.match({ name: 'peer-bad' })).rejects(new Error('connection refused'));

		const result = await collect(await getOp({ metric: 'm', replicated: true }));

		expect(result).to.deep.equal([{ id: 1, metric: 'm', node: 'peer-good' }]);
	});

	it('accepts a bare-array peer response (defensive unwrap)', async () => {
		global.server.nodes = [{ name: 'peer-a' }];
		sendOperationStub.resolves([{ id: 5, metric: 'm', node: 'peer-a' }]);

		const result = await collect(await getOp({ metric: 'm', replicated: true }));

		expect(result).to.deep.equal([{ id: 5, metric: 'm', node: 'peer-a' }]);
	});

	it('treats a malformed peer response (non-array results) as empty', async () => {
		global.server.nodes = [{ name: 'peer-good' }, { name: 'peer-weird' }];
		sendOperationStub
			.withArgs(sinon.match({ name: 'peer-good' }))
			.resolves({ results: [{ id: 1, metric: 'm', node: 'peer-good' }] });
		sendOperationStub.withArgs(sinon.match({ name: 'peer-weird' })).resolves({ results: 'not-an-array' });

		const result = await collect(await getOp({ metric: 'm', replicated: true }));

		expect(result).to.deep.equal([{ id: 1, metric: 'm', node: 'peer-good' }]);
	});

	it('includes local node results ahead of peer results', async () => {
		sinon
			.stub(hostnames, 'getAnalyticsHostnameTable')
			.returns({ get: sinon.stub().resolves({ hostname: 'local-host' }) });
		searchStub.returns(mockSearchIterable([{ id: [10, 12345], metric: 'm', total: 1 }]));
		global.server.nodes = [{ name: 'peer-a' }];
		sendOperationStub.resolves({ results: [{ id: 20, metric: 'm', node: 'peer-a', total: 2 }] });

		const result = await collect(await getOp({ metric: 'm', replicated: true }));

		expect(result).to.deep.equal([
			{ id: 10, metric: 'm', total: 1, node: 'local-host' },
			{ id: 20, metric: 'm', node: 'peer-a', total: 2 },
		]);
	});

	it('forces the `node` attribute into an explicit get_attributes list when replicated', async () => {
		global.server.nodes = [{ name: 'peer-a' }];
		sendOperationStub.resolves({ results: [] });

		await collect(await getOp({ metric: 'm', get_attributes: ['metric', 'total'], replicated: true }));

		const forwarded = sendOperationStub.firstCall.args[1];
		expect(forwarded.get_attributes).to.include('node');
	});

	it('does not fan out when `replicated` is not set', async () => {
		searchStub.returns(mockSearchIterable([{ id: [10, 1], metric: 'm', total: 1 }]));
		global.server.nodes = [{ name: 'peer-a' }];

		const result = await collect(await getOp({ metric: 'm', get_attributes: ['metric', 'total'] }));

		expect(sendOperationStub.called).to.be.false;
		expect(result).to.deep.equal([{ id: 10, metric: 'm', total: 1 }]);
	});

	it('does not fan out in standalone core (no server.nodes)', async () => {
		global.server.nodes = undefined;
		searchStub.returns(mockSearchIterable([{ id: [10, 1], metric: 'm' }]));

		const result = await collect(await getOp({ metric: 'm', get_attributes: ['metric'], replicated: true }));

		expect(sendOperationStub.called).to.be.false;
		expect(result).to.deep.equal([{ id: 10, metric: 'm' }]);
	});

	it('does not fan out when the analytics table already replicates (replicate !== false)', async () => {
		// `analytics_replicate: true` leaves the table `replicate` undefined; a local query
		// already holds every node's rows, so fanning out would double-count.
		delete global.databases.system.hdb_analytics.replicate;
		global.server.nodes = [{ name: 'peer-a' }];
		searchStub.returns(mockSearchIterable([{ id: [10, 1], metric: 'm', total: 1 }]));

		const result = await collect(await getOp({ metric: 'm', get_attributes: ['metric', 'total'], replicated: true }));

		expect(sendOperationStub.called).to.be.false;
		expect(result).to.deep.equal([{ id: 10, metric: 'm', total: 1 }]);
	});
});

describe('getOp (log filter)', () => {
	let searchStub;
	let originalDatabases;
	let originalServer;

	beforeEach(() => {
		originalDatabases = global.databases;
		originalServer = global.server;
		searchStub = sinon.stub().returns(mockSearchIterable([]));
		global.databases = { system: { hdb_analytics: { search: searchStub, replicate: true } } };
		global.server = { hostname: 'local-host', nodes: [] };
	});

	afterEach(() => {
		sinon.restore();
		global.databases = originalDatabases;
		global.server = originalServer;
	});

	it('adds a `log` equals condition when log is provided', async () => {
		await collect(await getOp({ metric: 'rocksdb-txnlog-stats', log: 'audit' }));

		const conditions = searchStub.firstCall.args[0].conditions;
		expect(conditions[0]).to.deep.equal({ attribute: 'metric', comparator: 'equals', value: 'rocksdb-txnlog-stats' });
		expect(conditions).to.deep.include({ attribute: 'log', comparator: 'equals', value: 'audit' });
	});

	it('does not add a `log` condition when log is omitted', async () => {
		await collect(await getOp({ metric: 'rocksdb-txnlog-stats' }));

		const conditions = searchStub.firstCall.args[0].conditions;
		expect(conditions.some((c) => c.attribute === 'log')).to.be.false;
	});

	it('rejects a `log` filter on a non-txnlog metric instead of silently returning nothing', async () => {
		let threw = false;
		try {
			await getOp({ metric: 'cpu-usage', log: 'audit' });
		} catch {
			threw = true;
		}
		expect(threw).to.be.true;
		expect(searchStub.called).to.be.false;
	});
});

describe('getOp (time-window condition order, #1796)', () => {
	let capturedRequest;
	let originalDatabases;
	let originalServer;

	beforeEach(() => {
		originalDatabases = global.databases;
		originalServer = global.server;
		capturedRequest = undefined;
		const search = (request) => {
			capturedRequest = request;
			return mockSearchIterable([]);
		};
		global.databases = { system: { hdb_analytics: { search, replicate: true } } };
		global.server = { hostname: 'local-host', nodes: [] };
	});

	afterEach(() => {
		global.databases = originalDatabases;
		global.server = originalServer;
	});

	// The planner estimates a primary-key `between` as a flat 10% of the table, so on a large
	// hdb_analytics table it drives iteration off the `metric` index and scans the metric's whole
	// history. A two-sided window must lead and pin execution order so the window drives the scan.
	// This assertion fails on the pre-fix ordering (metric first, no pin).
	it('leads with the id-range `between` and pins execution order for a bounded window', async () => {
		await collect(await getOp({ metric: 'utilization', start_time: 1000, end_time: 2000 }));

		assert.deepEqual(capturedRequest.conditions[0], { attribute: 'id', comparator: 'between', value: [1000, 2000] });
		assert.deepEqual(capturedRequest.conditions[1], {
			attribute: 'metric',
			comparator: 'equals',
			value: 'utilization',
		});
		assert.equal(capturedRequest.enforceExecutionOrder, true);
	});

	// An open-ended range can span the whole table, so we don't force it to drive — leave the planner
	// free rather than risk a full-table scan for a selective metric.
	it('does not pin an open-ended range (start_time only) and leaves it to the planner', async () => {
		await collect(await getOp({ metric: 'utilization', start_time: 1000 }));

		assert.equal(capturedRequest.enforceExecutionOrder, undefined);
		assert.deepEqual(capturedRequest.conditions[0], {
			attribute: 'metric',
			comparator: 'equals',
			value: 'utilization',
		});
		assert.ok(
			capturedRequest.conditions.some((c) => c.attribute === 'id' && c.comparator === 'greater_than_equal'),
			'the open-ended id range is still present as a filter'
		);
	});

	it('leaves reordering on (metric leads) when no time window is given', async () => {
		await collect(await getOp({ metric: 'utilization' }));

		assert.deepEqual(capturedRequest.conditions[0], {
			attribute: 'metric',
			comparator: 'equals',
			value: 'utilization',
		});
		assert.equal(
			capturedRequest.conditions.some((c) => c.attribute === 'id'),
			false
		);
		assert.equal(capturedRequest.enforceExecutionOrder, undefined);
	});
});

describe('getOp (bucket_ms)', () => {
	const HOUR = 3600000;
	let searchStub;
	let sendOperationStub;
	let originalDatabases;
	let originalServer;

	beforeEach(() => {
		originalDatabases = global.databases;
		originalServer = global.server;
		searchStub = sinon.stub().returns(mockSearchIterable([]));
		global.databases = { system: { hdb_analytics: { search: searchStub, replicate: true } } };
		sendOperationStub = sinon.stub();
		global.server = { hostname: 'local-host', nodes: [], replication: { sendOperationToNode: sendOperationStub } };
		sinon.stub(hostnames, 'getAnalyticsHostnameTable').returns({
			get: sinon.stub().callsFake(async (nodeId) => ({ hostname: `node-${nodeId}` })),
		});
	});

	afterEach(() => {
		sinon.restore();
		global.databases = originalDatabases;
		global.server = originalServer;
	});

	const window = { start_time: 1, end_time: 10 * HOUR };

	it('folds each node and series into one mean row per bucket, keeping per-period rates', async () => {
		searchStub.returns(
			mockSearchIterable([
				{ id: [HOUR + 1000, 1], metric: 'rocksdb-stats', database: 'data', bytesWritten: 100, size: 10, period: 60000 },
				{ id: [HOUR + 1000, 2], metric: 'rocksdb-stats', database: 'data', bytesWritten: 7, size: 1, period: 60000 },
				{ id: [HOUR + 2000, 1], metric: 'rocksdb-stats', database: 'other', bytesWritten: 5, size: 5, period: 60000 },
				{
					id: [HOUR + 61000, 1],
					metric: 'rocksdb-stats',
					database: 'data',
					bytesWritten: 300,
					size: 30,
					period: 60000,
				},
				{ id: [2 * HOUR, 1], metric: 'rocksdb-stats', database: 'data', bytesWritten: 1, size: 1, period: 30000 },
			])
		);

		const rows = await collect(await getOp({ metric: 'rocksdb-stats', bucket_ms: HOUR, ...window }));

		assert.deepEqual(rows, [
			{
				id: HOUR,
				metric: 'rocksdb-stats',
				database: 'data',
				bytesWritten: 200,
				size: 20,
				period: 60000,
				bucketRows: 2,
				node: 'node-1',
			},
			{
				id: HOUR,
				metric: 'rocksdb-stats',
				database: 'data',
				bytesWritten: 7,
				size: 1,
				period: 60000,
				bucketRows: 1,
				node: 'node-2',
			},
			{
				id: HOUR,
				metric: 'rocksdb-stats',
				database: 'other',
				bytesWritten: 5,
				size: 5,
				period: 60000,
				bucketRows: 1,
				node: 'node-1',
			},
			{
				id: 2 * HOUR,
				metric: 'rocksdb-stats',
				database: 'data',
				bytesWritten: 1,
				size: 1,
				period: 30000,
				bucketRows: 1,
				node: 'node-1',
			},
		]);
		// bytes over the bucket = bytesWritten × bucketRows; the rate against period is unchanged
		assert.equal(rows[0].bytesWritten * rows[0].bucketRows, 400);
	});

	it('weights per-observation statistics by count, takes peaks, and recomputes ratio', async () => {
		searchStub.returns(
			mockSearchIterable([
				{
					id: [HOUR, 1],
					metric: 'duration',
					path: 'a',
					count: 10,
					mean: 0,
					p90: 0,
					total: 5,
					ratio: 0.5,
					maxDepth: 3,
					time: HOUR,
				},
				{
					id: [HOUR + 1, 1],
					metric: 'duration',
					path: 'a',
					count: 90,
					mean: 100,
					p90: 200,
					total: 0,
					ratio: 0,
					maxDepth: 1,
					time: HOUR + 1,
				},
				{ id: [HOUR + 2, 1], metric: 'duration', path: 'b', count: 1, mean: 7 },
			])
		);

		const [a, b] = await collect(await getOp({ metric: 'duration', bucket_ms: HOUR, ...window }));

		assert.equal(a.path, 'a');
		assert.equal(a.count, 50);
		assert.equal(a.mean, 90);
		assert.equal(a.p90, 180);
		assert.equal(a.total, 2.5);
		assert.equal(a.ratio, 5 / 100);
		assert.equal(a.maxDepth, 3);
		assert.equal(a.time, HOUR + 1);
		assert.equal(a.bucketRows, 2);
		assert.equal(b.path, 'b');
		assert.equal(b.mean, 7);
	});

	it('keeps the newest row of a cumulative series instead of averaging it', async () => {
		searchStub.returns(
			mockSearchIterable([
				{
					id: [HOUR, 1],
					metric: 'fulltext',
					path: 'idx',
					series: 's',
					cumulative: true,
					completed: '9007199254740993',
					activeHandles: 4,
				},
				{
					id: [HOUR + 5, 1],
					metric: 'fulltext',
					path: 'idx',
					series: 's',
					cumulative: true,
					completed: '9007199254740997',
					activeHandles: 2,
				},
			])
		);

		const [row] = await collect(await getOp({ metric: 'fulltext', bucket_ms: HOUR, ...window }));

		assert.equal(row.completed, '9007199254740997');
		assert.equal(row.activeHandles, 2);
		assert.equal(row.bucketRows, 2);
	});

	it('reads grouping and weight inputs it was not asked for, then projects them away', async () => {
		searchStub.returns(
			mockSearchIterable([
				{ id: [HOUR, 1], metric: 'database-size', database: 'a', size: 10, count: 1 },
				{ id: [HOUR, 1], metric: 'database-size', database: 'b', size: 30, count: 1 },
			])
		);

		const rows = await collect(
			await getOp({ metric: 'database-size', bucket_ms: HOUR, get_attributes: ['size'], ...window })
		);

		const select = searchStub.firstCall.args[0].select;
		for (const attribute of ['size', 'id', 'database', 'table', 'count', 'total', 'cumulative']) {
			assert.ok(select.includes(attribute), `selects ${attribute}`);
		}
		assert.deepEqual(rows, [
			{ id: HOUR, size: 10, bucketRows: 1 },
			{ id: HOUR, size: 30, bucketRows: 1 },
		]);
	});

	it('emits one row per bucket when the scan is not in time order', async () => {
		// without a two-sided window the planner picks the lead, and an `or` runs branch by branch
		searchStub.returns(
			mockSearchIterable([
				{ id: [HOUR + 1, 1], metric: 'm', value: 1 },
				{ id: [2 * HOUR + 1, 1], metric: 'm', value: 5 },
				{ id: [HOUR + 2, 1], metric: 'm', value: 3 },
			])
		);

		const rows = await collect(await getOp({ metric: 'm', bucket_ms: HOUR, start_time: 1 }));

		assert.deepEqual(
			rows.map(({ id, value, bucketRows }) => ({ id, value, bucketRows })),
			[
				{ id: HOUR, value: 2, bucketRows: 2 },
				{ id: 2 * HOUR, value: 5, bucketRows: 1 },
			]
		);
	});

	it('ignores coalesce_time when bucketing', async () => {
		searchStub.returns(mockSearchIterable([{ id: [HOUR + 10, 1], metric: 'm', value: 1 }]));

		const rows = await collect(await getOp({ metric: 'm', bucket_ms: HOUR, coalesce_time: true, ...window }));

		assert.equal(rows[0].id, HOUR);
	});

	it('folds peer rows on the coordinator, whether or not the peer bucketed them', async () => {
		global.databases.system.hdb_analytics.replicate = false;
		global.server.nodes = [{ name: 'old-peer' }, { name: 'new-peer' }];
		// a peer that predates bucket_ms returns its stored rows
		sendOperationStub.withArgs(sinon.match({ name: 'old-peer' })).resolves({
			results: [
				{ id: HOUR + 1, metric: 'm', node: 'old-peer', value: 1, period: 60000 },
				{ id: HOUR + 2, metric: 'm', node: 'old-peer', value: 3, period: 60000 },
			],
		});
		sendOperationStub.withArgs(sinon.match({ name: 'new-peer' })).resolves({
			results: [{ id: HOUR, metric: 'm', node: 'new-peer', value: 4, period: 60000, bucketRows: 60 }],
		});

		const rows = await collect(
			await getOp({ metric: 'm', bucket_ms: HOUR, replicated: true, get_attributes: ['value'], ...window })
		);

		const forwarded = sendOperationStub.firstCall.args[1];
		assert.equal(forwarded.bucket_ms, HOUR);
		assert.ok(forwarded.get_attributes.includes('metric') && forwarded.get_attributes.includes('count'));
		assert.deepEqual(rows, [
			{ id: HOUR, node: 'old-peer', value: 2, bucketRows: 2 },
			{ id: HOUR, node: 'new-peer', value: 4, bucketRows: 60 },
		]);
	});
});
