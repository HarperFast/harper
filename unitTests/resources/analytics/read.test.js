'use strict';

const { expect } = require('chai');
const assert = require('node:assert/strict');
const { describe, it } = require('mocha');
const sinon = require('sinon');
const { METRIC } = require('#js/resources/analytics/metadata');
const {
	getOp,
	listMetrics,
	describeMetric,
	bucketResults /* collectDistinctValues */,
} = require('#src/resources/analytics/read');
const { getThisNodeName } = require('#src/server/nodeName');
const hostnames = require('#src/resources/analytics/hostnames');
const { describeAnalytics } = require('#src/resources/analytics/write');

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
	let originalDatabases;

	beforeEach(() => {
		originalDatabases = global.databases;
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
		global.databases = originalDatabases;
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
	let originalDatabases;

	beforeEach(() => {
		originalDatabases = global.databases;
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
		global.databases = originalDatabases;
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

describe('describeMetric declarations', () => {
	let originalDatabases;
	let rows = [];
	before(() => {
		originalDatabases = global.databases;
		global.databases = {
			system: {
				hdb_analytics: {
					search: () => ({
						async *[Symbol.asyncIterator]() {
							yield* rows;
						},
					}),
				},
			},
		};
	});
	after(() => {
		global.databases = originalDatabases;
	});

	it('returns the declaration beside the recorded attributes, and alone before any row', async () => {
		const declaration = { labels: { path: 'route' }, unit: 'milliseconds', description: 'Declared for describe.' };
		assert.strictEqual(await describeAnalytics('describe-declared', declaration), true);
		rows = [];
		assert.deepStrictEqual(await describeMetric('describe-declared'), { declaration });
		rows = [{ id: [1, 1], metric: 'describe-declared', path: '/x', method: 'GET', count: 1 }];
		const described = await describeMetric('describe-declared');
		assert.deepStrictEqual(described.declaration, declaration);
		assert.ok(described.attributes.some((attribute) => attribute.name === 'path'));
		assert.deepStrictEqual((await describeMetric('connection')).declaration, {
			labels: { path: 'protocol', method: 'event' },
		});
		rows = [];
		assert.deepStrictEqual(await describeMetric('describe-undeclared'), {});
		assert.strictEqual(await describeAnalytics('describe-defaults', { labels: { path: 'path' } }), true);
		assert.deepStrictEqual(await describeMetric('describe-defaults'), { declaration: {} });
		const { measures } = (await describeMetric('memory')).declaration;
		assert.strictEqual(measures.heapUsed, 'bytes');
		assert.strictEqual((await describeMetric('rocksdb-stats')).declaration.measures.stallMicros, 'microseconds');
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

	it('closes an open end for a bucketed read so the window leads in time order', async () => {
		await collect(await getOp({ metric: 'utilization', start_time: 1000, bucket_ms: 60000 }));

		assert.deepEqual(capturedRequest.conditions[0], {
			attribute: 'id',
			comparator: 'between',
			value: [1000, Number.MAX_SAFE_INTEGER],
		});
		assert.equal(capturedRequest.enforceExecutionOrder, true);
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

describe('bucketResults', () => {
	const HOUR = 3600000;

	it('emits each bucket of an ordered stream as soon as the stream passes it', async () => {
		let pulled = 0;
		async function* rows() {
			for (const time of [HOUR, HOUR + 1, 2 * HOUR, 2 * HOUR + 1]) {
				pulled++;
				yield { id: [time, 1], metric: 'm', value: time };
			}
		}
		const buckets = bucketResults(rows(), HOUR, true);

		const { value: first } = await buckets.next();

		assert.equal(first.id[0], HOUR);
		assert.equal(first.bucketRows, 2);
		assert.equal(pulled, 3);
	});

	it('starts a series over from its newest row when it turns cumulative or stops being', async () => {
		const rows = [
			{ id: [HOUR, 1], metric: 'm', value: 1, gauge: 5 },
			{ id: [HOUR + 1, 1], metric: 'm', cumulative: true, value: '9007199254740993' },
			{ id: [2 * HOUR, 1], metric: 'm', cumulative: true, value: '7', stale: 1 },
			{ id: [2 * HOUR + 1, 1], metric: 'm', value: 3 },
		];

		const folded = await collect(bucketResults(rows, HOUR, true));

		assert.deepEqual(folded, [
			{ id: [HOUR, 1], metric: 'm', cumulative: true, value: '9007199254740993', bucketRows: 1 },
			{ id: [2 * HOUR, 1], metric: 'm', value: 3, bucketRows: 1 },
		]);
	});

	it('gives a bucket of single-sample periods a ratio and keeps a peer bucket ratio on refolding', async () => {
		const stored = [
			{ id: [HOUR, 1], metric: 'success', count: 1, total: 1 },
			{ id: [HOUR + 1, 1], metric: 'success', count: 3, total: 0 },
		];
		const [single] = await collect(bucketResults(stored, HOUR, true));
		assert.equal(single.ratio, 1 / 4);

		const peerRow = { id: HOUR, metric: 'm', node: 'peer', count: 50, total: 10, ratio: 1, bucketRows: 2 };
		const [refolded] = await collect(bucketResults([peerRow], HOUR, false, true));
		assert.equal(refolded.ratio, 1);
		assert.equal(refolded.bucketRows, 2);
	});

	it('weighs every stored row as one row, whatever measure it carries', async () => {
		const stored = [
			{ id: [HOUR, 1], metric: 'custom', count: 1, bucketRows: 100 },
			{ id: [HOUR + 1, 1], metric: 'custom', count: 3, bucketRows: 1 },
		];

		const [folded] = await collect(bucketResults(stored, HOUR, true));

		assert.equal(folded.count, 2);
		assert.equal(folded.bucketRows, 2);
	});

	it('keeps a peak through non-finite values and groups bigint series values', async () => {
		const rows = [
			{ id: [HOUR, 1], metric: 'm', series: 10n, maxDepth: 4 },
			{ id: [HOUR + 1, 1], metric: 'm', series: 10n, maxDepth: null },
			{ id: [HOUR + 2, 1], metric: 'm', series: 10n, maxDepth: NaN },
			{ id: [HOUR + 3, 1], metric: 'm', series: '10n', maxDepth: 1 },
		];

		const folded = await collect(bucketResults(rows, HOUR, true));

		assert.equal(folded.length, 2);
		assert.equal(folded[0].maxDepth, 4);
		assert.equal(folded[0].bucketRows, 3);
		assert.equal(folded[1].series, '10n');
	});

	it('does not count a row from the regime a bucket has already left', async () => {
		const rows = [
			{ id: [HOUR + 1, 1], metric: 'm', count: 3 },
			{ id: [HOUR, 1], metric: 'm', cumulative: true, value: '7' },
		];

		const folded = await collect(bucketResults(rows, HOUR, false));

		assert.deepEqual(folded, [{ id: [HOUR, 1], metric: 'm', count: 3, bucketRows: 1 }]);
	});

	it('weighs a raw row from a pre-bucket_ms peer as one row even when it carries bucketRows', async () => {
		const rows = [
			{ id: HOUR + 1000, metric: 'm', node: 'legacy', count: 1, total: 1, bucketRows: 100 },
			{ id: HOUR + 1001, metric: 'm', node: 'legacy', count: 3, total: 0, bucketRows: 1 },
		];

		const [folded] = await collect(bucketResults(rows, HOUR, false));

		assert.equal(folded.count, 2);
		assert.equal(folded.ratio, 1 / 4);
		assert.equal(folded.bucketRows, 2);
	});

	it('folds a cumulative switch the same whatever order unordered rows arrive in', async () => {
		const newest = { id: [HOUR + 2, 1], metric: 'm', value: 3 };
		const switchRow = { id: [HOUR + 1, 1], metric: 'm', cumulative: true, value: '2' };
		const oldest = { id: [HOUR, 1], metric: 'm', value: 1 };

		for (const rows of [
			[newest, switchRow, oldest],
			[switchRow, newest, oldest],
			[oldest, newest, switchRow],
		]) {
			const folded = await collect(bucketResults(rows, HOUR, false));

			assert.deepEqual(folded, [{ id: [HOUR, 1], metric: 'm', value: 3, bucketRows: 1 }]);
		}
	});

	it('skips a malformed element instead of failing the stream', async () => {
		const rows = [null, 'x', { id: HOUR, metric: 'm', node: 'peer', value: 1, bucketRows: Infinity }];

		const folded = await collect(bucketResults(rows, HOUR, false));

		assert.deepEqual(folded, [{ id: HOUR, metric: 'm', node: 'peer', value: 1, bucketRows: 1 }]);
	});
});

describe('getOp (bucket_ms, replicated)', () => {
	const HOUR = 3600000;
	let originalDatabases;
	let originalServer;
	let forwarded;

	beforeEach(() => {
		originalDatabases = global.databases;
		originalServer = global.server;
		forwarded = [];
		global.databases = { system: { hdb_analytics: { search: () => mockSearchIterable([]), replicate: false } } };
		const responses = {
			'old-peer': {
				results: [
					{ id: HOUR + 1, metric: 'm', node: 'old-peer', value: 1, count: 10, total: 5, ratio: 0.5 },
					{ id: HOUR + 2, metric: 'm', node: 'old-peer', value: 3, count: 90, total: 0, ratio: 0 },
					// a raw row that happens to sit on a bucket edge does not make the response a bucketed one
					{ id: HOUR, metric: 'm', node: 'old-peer', value: 2, bucketRows: 50 },
					null,
				],
			},
			'new-peer': { results: [{ id: HOUR, metric: 'm', node: 'new-peer', value: 4, bucketRows: 60, count: 5 }] },
		};
		global.server = {
			hostname: 'local-host',
			nodes: [{ name: 'old-peer' }, { name: 'new-peer' }],
			replication: {
				sendOperationToNode: async (node, request) => {
					forwarded.push(request);
					return responses[node.name];
				},
			},
		};
	});

	afterEach(() => {
		global.databases = originalDatabases;
		global.server = originalServer;
	});

	it('forwards get_attributes ["*"] to peers unchanged', async () => {
		await collect(
			await getOp({ metric: 'm', bucket_ms: HOUR, replicated: true, get_attributes: ['*'], start_time: 1, end_time: 2 })
		);

		assert.deepEqual(forwarded[0].get_attributes, ['*']);
	});

	it('folds every peer response on the coordinator, whether or not the peer bucketed it', async () => {
		const rows = await collect(
			await getOp({
				metric: 'm',
				bucket_ms: HOUR,
				replicated: true,
				get_attributes: ['value', 'ratio'],
				start_time: 1,
				end_time: 10 * HOUR,
				coalesce_time: true,
			})
		);

		assert.equal(forwarded[0].bucket_ms, HOUR);
		assert.equal('coalesce_time' in forwarded[0], false);
		assert.ok(forwarded[0].get_attributes.includes('metric') && forwarded[0].get_attributes.includes('count'));
		assert.deepEqual(rows, [
			{ id: HOUR, node: 'old-peer', value: 2, ratio: 0.05, bucketRows: 3 },
			{ id: HOUR, node: 'new-peer', value: 4, bucketRows: 60 },
		]);
	});
});
