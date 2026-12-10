import assert from 'node:assert';
import {
	findStrandedProxiedSubscriptions,
	isProxiedReport,
	isRetiredSessionReport,
	proxiedSubscriptionKey,
	proxiedSubscriptions,
	relayedProxiedSubscriptions,
	removeRestoredNodeFromFailoverEntry,
	retireProxiedSubscription,
	retireProxiedSubscriptions,
	withRelayedNodes,
} from '#src/pro/replication/subscriptionManager';

const peerUrl = 'wss://peer:9933';
const failedUrl = 'wss://failed:9933';

describe('isProxiedReport', () => {
	it('is a report whose connection dials a peer for another node', () => {
		assert.strictEqual(isProxiedReport({ url: peerUrl, subscriptionUrl: failedUrl }), true);
	});
	it('is not a primary connection’s report, nor one without a subscription url', () => {
		assert.strictEqual(isProxiedReport({ url: peerUrl, subscriptionUrl: peerUrl }), false);
		assert.strictEqual(isProxiedReport({ url: peerUrl }), false);
		assert.strictEqual(isProxiedReport(undefined), false);
	});
});

describe('isRetiredSessionReport for proxied reports', () => {
	const entry = { assignment: 7 };
	const proxied = (assignment) => ({ url: peerUrl, subscriptionUrl: failedUrl, assignment });

	it('accepts the live proxied subscription’s report, whose assignment is not the entry’s', () => {
		assert.strictEqual(isRetiredSessionReport(entry, proxied(9), { assignment: 9 }), false);
	});
	it('rejects a report from a proxied subscription that was re-placed since', () => {
		assert.strictEqual(isRetiredSessionReport(entry, proxied(8), { assignment: 9 }), true);
	});
	it('rejects a proxied report once its subscription is torn down', () => {
		assert.strictEqual(isRetiredSessionReport(entry, proxied(8), undefined), true);
	});
	it('rejects a proxied report even when it matches the entry’s own assignment', () => {
		assert.strictEqual(isRetiredSessionReport(entry, proxied(7), { assignment: 9 }), true);
	});
	it('accepts a proxied report without an assignment', () => {
		assert.strictEqual(isRetiredSessionReport(entry, proxied(undefined), undefined), false);
	});
	it('still fences a primary report by the entry’s assignment', () => {
		const primary = { url: peerUrl, subscriptionUrl: peerUrl, assignment: 6 };
		assert.strictEqual(isRetiredSessionReport(entry, primary, { assignment: 6 }), true);
		assert.strictEqual(isRetiredSessionReport(entry, { ...primary, assignment: 7 }), false);
	});
});

describe('proxiedSubscriptionKey', () => {
	it('separates databases, relaying peers and proxied nodes', () => {
		const keys = new Set([
			proxiedSubscriptionKey('data', peerUrl, failedUrl),
			proxiedSubscriptionKey('other', peerUrl, failedUrl),
			proxiedSubscriptionKey('data', failedUrl, peerUrl),
		]);
		assert.strictEqual(keys.size, 3);
	});
});

describe('findStrandedProxiedSubscriptions', () => {
	const responsive = { threadId: 1 };
	const silent = { threadId: 2 };
	const subscription = (worker, name) => ({
		database: 'data',
		node: { name },
		connectingNode: {},
		worker,
		assignment: 1,
	});

	it('finds those on a worker outside the pool: exited, never placed, or silent', () => {
		const onResponsive = subscription(responsive, 'a');
		const onSilent = subscription(silent, 'b');
		const unplaced = subscription(undefined, 'c');
		assert.deepStrictEqual(findStrandedProxiedSubscriptions([onResponsive, onSilent, unplaced], [responsive]), [
			onSilent,
			unplaced,
		]);
	});
	it('finds none when the pool is empty, so nothing is re-placed with nowhere to go', () => {
		assert.deepStrictEqual(findStrandedProxiedSubscriptions([subscription(silent, 'b')], []), []);
	});
	it('keeps one on a sole silent worker that the pool had to keep', () => {
		assert.deepStrictEqual(findStrandedProxiedSubscriptions([subscription(silent, 'b')], [silent]), []);
	});
});

describe('proxied subscription retirement', () => {
	const database = 'data';
	const record = (worker, nodeName = 'failed') => ({
		database,
		url: peerUrl,
		node: { name: nodeName, url: failedUrl },
		connectingNode: { name: 'peer' },
		worker,
		assignment: 1,
	});
	const recordingWorker = () => ({
		posted: [],
		postMessage(message) {
			this.posted.push(message);
		},
	});
	afterEach(() => proxiedSubscriptions.clear());

	it('drops the record, which fences its reports, and has a live owner close it without touching status', () => {
		const worker = recordingWorker();
		const subscription = record(worker);
		proxiedSubscriptions.set(proxiedSubscriptionKey(database, peerUrl, failedUrl), subscription);
		retireProxiedSubscription(subscription, [worker]);
		assert.strictEqual(proxiedSubscriptions.size, 0);
		assert.deepStrictEqual(worker.posted, [
			{ type: 'unsubscribe-from-node', database, url: peerUrl, nodes: [subscription.node], clearStatus: true },
		]);
	});
	it('posts nothing to an owner that has exited', () => {
		const worker = recordingWorker();
		const subscription = record(worker);
		proxiedSubscriptions.set(proxiedSubscriptionKey(database, peerUrl, failedUrl), subscription);
		retireProxiedSubscription(subscription, []);
		assert.strictEqual(proxiedSubscriptions.size, 0);
		assert.deepStrictEqual(worker.posted, []);
	});
	it('leaves a newer placement under the same key in place', () => {
		const older = record(recordingWorker());
		const newer = record(recordingWorker());
		proxiedSubscriptions.set(proxiedSubscriptionKey(database, peerUrl, failedUrl), newer);
		retireProxiedSubscription(older, []);
		assert.strictEqual(proxiedSubscriptions.get(proxiedSubscriptionKey(database, peerUrl, failedUrl)), newer);
	});
	it('retires only the records that match', () => {
		const kept = { ...record(undefined, 'kept'), node: { name: 'kept', url: 'wss://kept:9933' } };
		proxiedSubscriptions.set(proxiedSubscriptionKey(database, peerUrl, failedUrl), record(undefined));
		proxiedSubscriptions.set(proxiedSubscriptionKey(database, peerUrl, kept.node.url), kept);
		retireProxiedSubscriptions((subscription) => subscription.node.name === 'failed');
		assert.deepStrictEqual([...proxiedSubscriptions.values()], [kept]);
	});
	it('is torn down on the worker the registry names, not the node’s latest placement', () => {
		const owner = recordingWorker();
		const other = recordingWorker();
		const node = { name: 'failed', url: failedUrl };
		Object.defineProperty(node, 'worker', { value: other, configurable: true });
		proxiedSubscriptions.set(proxiedSubscriptionKey(database, peerUrl, failedUrl), { ...record(owner), node });
		removeRestoredNodeFromFailoverEntry({ url: peerUrl, nodes: [{ name: 'peer' }, node] }, node, database, () => {});
		assert.strictEqual(owner.posted.length, 1);
		assert.strictEqual(other.posted.length, 0);
	});
	it('is dropped when a restored node is removed from its relay’s list', () => {
		const node = { name: 'failed', url: failedUrl };
		proxiedSubscriptions.set(proxiedSubscriptionKey(database, peerUrl, failedUrl), record(undefined));
		const requests = [];
		removeRestoredNodeFromFailoverEntry({ url: peerUrl, nodes: [{ name: 'peer' }, node] }, node, database, (request) =>
			requests.push(request)
		);
		assert.strictEqual(proxiedSubscriptions.size, 0);
		assert.strictEqual(requests[0].clearStatus, true, 'its teardown must stay off the relay’s shared status');
	});
});

describe('nodes relayed through a peer', () => {
	const database = 'data';
	const relayedRecord = (url, nodeName) => ({
		database,
		url,
		node: { name: nodeName, url: `wss://${nodeName}:9933` },
		connectingNode: {},
		worker: undefined,
		assignment: 1,
	});
	afterEach(() => proxiedSubscriptions.clear());

	it('come from the registry, by database and relay', () => {
		const viaPeer = relayedRecord(peerUrl, 'a');
		proxiedSubscriptions.set('1', viaPeer);
		proxiedSubscriptions.set('2', relayedRecord(failedUrl, 'b'));
		proxiedSubscriptions.set('3', { ...relayedRecord(peerUrl, 'c'), database: 'other' });
		assert.deepStrictEqual(relayedProxiedSubscriptions(database, peerUrl), [viaPeer]);
	});
	it('fill in what the relay’s reset list lost, without duplicating what it kept', () => {
		const peer = { name: 'peer' };
		const kept = { name: 'a' };
		const lost = relayedRecord(peerUrl, 'b');
		const merged = withRelayedNodes([peer, kept], [relayedRecord(peerUrl, 'a'), lost]);
		assert.deepStrictEqual(merged, [peer, kept, lost.node]);
	});
});
