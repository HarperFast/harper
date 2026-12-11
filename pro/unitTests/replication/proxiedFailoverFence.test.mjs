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
	chooseFailoverRelay,
	passRelayedOnward,
	recordProxiedPlacement,
	relayedOriginExpired,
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
		removeRestoredNodeFromFailoverEntry({ url: peerUrl, nodes: [{ name: 'peer' }, node] }, node, database, () => {}, [
			owner,
			other,
		]);
		assert.strictEqual(owner.posted.length, 1);
		assert.strictEqual(other.posted.length, 0);
	});
	it('is dropped when a restored node is removed from its relay’s list', () => {
		const node = { name: 'failed', url: failedUrl };
		// A main-thread fallback session is torn down in place.
		proxiedSubscriptions.set(proxiedSubscriptionKey(database, peerUrl, failedUrl), {
			...record(undefined),
			onMain: true,
		});
		const requests = [];
		removeRestoredNodeFromFailoverEntry(
			{ url: peerUrl, nodes: [{ name: 'peer' }, node] },
			node,
			database,
			(request) => requests.push(request),
			[]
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
});

describe('chooseFailoverRelay', () => {
	const entries = {
		a: { connected: true, nodes: [{ name: 'a', shard: 1 }] },
		b: { connected: false, nodes: [{ name: 'b', shard: 1 }] },
		c: { connected: true, nodes: [{ name: 'c', shard: 2 }] },
		d: { connected: true, nodes: [{ name: 'd', shard: 1 }] },
	};
	const choose = (overrides) =>
		chooseFailoverRelay({
			nodeNames: ['a', 'b', 'c', 'd', 'e'],
			fromName: 'b',
			shard: 1,
			excluded: new Set(['b']),
			entryFor: (name) => entries[name],
			canRelay: () => true,
			...overrides,
		})?.name;

	it('walks the shared sorted order from the failed node, skipping a disconnected, other-shard or absent entry', () => {
		assert.strictEqual(choose(), 'd');
	});
	it('wraps around past the end', () => {
		assert.strictEqual(choose({ fromName: 'd', excluded: new Set(['d']) }), 'a');
	});
	it('starts from the first name when the relay is no longer a member', () => {
		assert.strictEqual(choose({ fromName: 'gone', excluded: new Set(['gone']) }), 'a');
	});
	it('skips excluded names and peers that may not relay', () => {
		assert.strictEqual(choose({ excluded: new Set(['b', 'd']) }), 'a');
		assert.strictEqual(choose({ canRelay: (name) => name !== 'd' }), 'a');
		assert.strictEqual(choose({ shard: 3 }), undefined);
	});
	it('skips a peer this node has unsubscribed from, whether or not its disconnect was reported', () => {
		const unsubscribed = { ...entries, d: { ...entries.d, unsubscribed: true } };
		assert.strictEqual(choose({ entryFor: (name) => unsubscribed[name] }), 'a');
		const neverReported = { ...entries, d: { ...entries.d, connected: undefined, unsubscribed: true } };
		assert.strictEqual(choose({ entryFor: (name) => neverReported[name] }), 'a');
	});
});

describe('handing relayed proxies on', () => {
	const database = 'data';
	const recordingWorker = () => ({
		posted: [],
		postMessage(message) {
			this.posted.push(message);
		},
	});
	const relayedVia = (worker, nodeName) => {
		const subscription = {
			database,
			url: peerUrl,
			node: { name: nodeName, url: `wss://${nodeName}:9933` },
			connectingNode: { name: 'peer' },
			worker,
			assignment: 1,
		};
		proxiedSubscriptions.set(proxiedSubscriptionKey(database, peerUrl, subscription.node.url), subscription);
		return subscription;
	};
	const relayEntry = () => ({ nodes: [{ name: 'next', url: 'wss://next:9933' }] });
	afterEach(() => proxiedSubscriptions.clear());

	it('places each origin through the new relay before retiring its old record on its registered owner', () => {
		const owner = recordingWorker();
		const subscription = relayedVia(owner, 'a');
		const entry = relayEntry();
		const order = [];
		const { placed } = passRelayedOnward([subscription], {
			relayFor: () => entry,
			place: (node, db, relayNode) => order.push(['place', node.name, relayNode.name, proxiedSubscriptions.size]),
			retireWithoutRelay: true,
			liveWorkers: [owner],
		});
		assert.strictEqual(placed, 1);
		assert.deepStrictEqual(order, [['place', 'a', 'next', 1]], 'the old record still exists while placing');
		assert.strictEqual(proxiedSubscriptions.size, 0);
		assert.deepStrictEqual(
			owner.posted.map((message) => message.clearStatus),
			[true]
		);
		assert.deepStrictEqual(
			entry.nodes.map((node) => node.name),
			['next', 'a']
		);
	});
	it('leaves the new relay’s list unchanged when placing throws, so a later hand-off does not skip the origin', () => {
		const owner = recordingWorker();
		const subscription = relayedVia(owner, 'a');
		const shared = relayEntry();
		const { placed, kept } = passRelayedOnward([subscription], {
			relayFor: () => shared,
			place: () => {
				throw new Error('dispatch failed');
			},
			retireWithoutRelay: true,
			liveWorkers: [owner],
		});
		assert.strictEqual(placed, 0);
		assert.deepStrictEqual(kept, [subscription], 'returned for a retry');
		assert.deepStrictEqual(
			shared.nodes.map((node) => node.name),
			['next']
		);
		// The disconnect path's skip (already on the relay) must not now treat it as moved and retire it.
		const skipAsDisconnectDoes = ({ node }) => shared.nodes.some((existing) => existing.name === node.name);
		assert.strictEqual(skipAsDisconnectDoes(subscription), false);
		assert.strictEqual(proxiedSubscriptions.size, 1);
	});
	it('returns a record with no relay for a retry when its relay may come back', () => {
		const subscription = relayedVia(undefined, 'a');
		const { kept } = passRelayedOnward([subscription], {
			relayFor: () => undefined,
			place: () => {},
			retireWithoutRelay: false,
			liveWorkers: [],
		});
		assert.deepStrictEqual(kept, [subscription]);
	});
	it('keeps the old record when placing throws', () => {
		const owner = recordingWorker();
		const subscription = relayedVia(owner, 'a');
		passRelayedOnward([subscription], {
			relayFor: relayEntry,
			place: () => {
				throw new Error('dispatch failed');
			},
			retireWithoutRelay: true,
			liveWorkers: [owner],
		});
		assert.strictEqual(proxiedSubscriptions.size, 1);
		assert.deepStrictEqual(owner.posted, []);
	});
	it('retires a record with no relay only when its relay is gone', () => {
		const kept = relayedVia(undefined, 'a');
		passRelayedOnward([kept], {
			relayFor: () => undefined,
			place: () => {},
			retireWithoutRelay: false,
			liveWorkers: [],
		});
		assert.strictEqual(proxiedSubscriptions.size, 1);
		passRelayedOnward([kept], {
			relayFor: () => undefined,
			place: () => {},
			retireWithoutRelay: true,
			liveWorkers: [],
		});
		assert.strictEqual(proxiedSubscriptions.size, 0);
	});
	it('treats an origin past its failover endTime as expired, and one without an endTime as live', () => {
		assert.strictEqual(relayedOriginExpired({ node: { endTime: 1_000 } }, 2_000), true);
		assert.strictEqual(relayedOriginExpired({ node: { endTime: 3_000 } }, 2_000), false);
		assert.strictEqual(relayedOriginExpired({ node: {} }, 2_000), false);
	});
	it('retires an expired relayed origin on a removed relay without placing it', () => {
		const owner = recordingWorker();
		const expired = relayedVia(owner, 'a');
		expired.node.endTime = Date.now() - 1;
		const live = relayedVia(undefined, 'b');
		const placed = [];
		passRelayedOnward([expired, live], {
			relayFor: relayEntry,
			place: (node) => placed.push(node.name),
			skip: (subscription) => relayedOriginExpired(subscription),
			retireWithoutRelay: true,
			liveWorkers: [owner],
		});
		assert.deepStrictEqual(placed, ['b']);
		assert.strictEqual(proxiedSubscriptions.size, 0);
		assert.strictEqual(owner.posted.length, 1, 'the expired proxy is torn down on its owner');
	});
	it('retires a skipped record without placing it (moved already, expired, or the restored node itself)', () => {
		const subscription = relayedVia(undefined, 'a');
		let placements = 0;
		passRelayedOnward([subscription], {
			relayFor: relayEntry,
			place: () => placements++,
			skip: () => true,
			retireWithoutRelay: false,
			liveWorkers: [],
		});
		assert.strictEqual(placements, 0);
		assert.strictEqual(proxiedSubscriptions.size, 0);
	});
	it('moves every relayed proxy to a restored peer, each torn down on its own registered owner', () => {
		const ownerA = recordingWorker();
		const ownerB = recordingWorker();
		const restored = { nodes: [{ name: 'restored', url: 'wss://restored:9933' }] };
		const subscriptions = [relayedVia(ownerA, 'a'), relayedVia(ownerB, 'b')];
		const placedThrough = [];
		passRelayedOnward(subscriptions, {
			relayFor: () => restored,
			place: (node, db, relayNode) => placedThrough.push(`${node.name}>${relayNode.name}`),
			retireWithoutRelay: false,
			liveWorkers: [ownerA, ownerB],
		});
		assert.deepStrictEqual(placedThrough, ['a>restored', 'b>restored']);
		assert.strictEqual(ownerA.posted.length, 1);
		assert.strictEqual(ownerB.posted.length, 1);
		assert.strictEqual(proxiedSubscriptions.size, 0);
	});
});

describe('recordProxiedPlacement', () => {
	const database = 'data';
	const node = { name: 'failed', url: failedUrl };
	const recordingWorker = () => ({
		posted: [],
		postMessage(message) {
			this.posted.push(message);
		},
	});
	const placement = (worker, assignment, onMain = false) => ({
		database,
		url: peerUrl,
		node,
		connectingNode: { name: 'peer' },
		worker,
		onMain,
		assignment,
	});
	afterEach(() => proxiedSubscriptions.clear());

	it('registers a first placement', () => {
		const first = placement(recordingWorker(), 1);
		recordProxiedPlacement(first, []);
		assert.strictEqual(proxiedSubscriptions.get(proxiedSubscriptionKey(database, peerUrl, failedUrl)), first);
	});
	it('replaces a predecessor on another owner and retires it there', () => {
		const oldOwner = recordingWorker();
		recordProxiedPlacement(placement(oldOwner, 1), []);
		const next = placement(recordingWorker(), 2);
		recordProxiedPlacement(next, [oldOwner]);
		assert.strictEqual(proxiedSubscriptions.get(proxiedSubscriptionKey(database, peerUrl, failedUrl)), next);
		assert.deepStrictEqual(
			oldOwner.posted.map((message) => message.type),
			['unsubscribe-from-node']
		);
	});
	it('does not tear down the connection a same-owner re-placement reuses', () => {
		const owner = recordingWorker();
		recordProxiedPlacement(placement(owner, 1), [owner]);
		recordProxiedPlacement(placement(owner, 2), [owner]);
		assert.deepStrictEqual(owner.posted, []);
		assert.strictEqual(proxiedSubscriptions.get(proxiedSubscriptionKey(database, peerUrl, failedUrl)).assignment, 2);
	});
});
