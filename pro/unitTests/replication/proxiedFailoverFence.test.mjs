import assert from 'node:assert';
import {
	chooseFailoverRelay,
	findSilentProxies,
	isProxiedReport,
	isRetiredSessionReport,
	paceProxyMove,
	planHostedProxyMoves,
	proxyOwnerKey,
	proxyOwners,
	proxyWorker,
	removeRestoredNodeFromFailoverEntry,
	retireProxy,
	stalledOwnerRetirements,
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

function worker(threadId) {
	return {
		threadId,
		messages: [],
		postMessage(message) {
			this.messages.push(message);
		},
	};
}
// A failover node as both entries hold it: one object, its own entry's nodes[0] and a hosted proxy.
function failedNode(nodeWorker) {
	const node = { name: 'failed', url: failedUrl };
	if (nodeWorker) Object.defineProperty(node, 'worker', { value: nodeWorker, configurable: true });
	return node;
}

describe('proxy owner records', () => {
	afterEach(() => proxyOwners.clear());

	it('are keyed by database, relaying peer and proxied node', () => {
		const key = proxyOwnerKey('data', peerUrl, { url: failedUrl });
		assert.notStrictEqual(key, proxyOwnerKey('other', peerUrl, { url: failedUrl }));
		assert.notStrictEqual(key, proxyOwnerKey('data', failedUrl, { url: failedUrl }));
		assert.notStrictEqual(key, proxyOwnerKey('data', peerUrl, { url: 'wss://third:9933' }));
	});
	it('name the proxy’s worker even after the shared node object was repointed', () => {
		const proxyOwner = worker(2);
		const node = failedNode(worker(5)); // the restore path placed the node's own subscription on worker 5
		proxyOwners.set(proxyOwnerKey('data', peerUrl, node), { worker: proxyOwner, onMain: false, assignment: 3 });
		assert.strictEqual(proxyWorker('data', peerUrl, node), proxyOwner);
		assert.strictEqual(proxyWorker('data', 'wss://elsewhere:9933', node), node.worker, 'no record: the node’s own');
	});
	it('read a proxy whose placement threw or was dropped as having no worker, so the sweep places it again', () => {
		const node = failedNode(worker(5));
		proxyOwners.set(proxyOwnerKey('data', peerUrl, node), { onMain: false });
		assert.strictEqual(proxyWorker('data', peerUrl, node), undefined);
		const entry = { url: peerUrl, nodes: [{ name: 'peer', url: peerUrl }, node] };
		const map = new Map([[peerUrl, new Map([['data', entry]])]]);
		const pool = [node.worker];
		assert.deepStrictEqual(
			findSilentProxies(map, pool, pool, (database, e, n) => proxyWorker(database, e.url, n)),
			[{ entry, database: 'data', node, live: false }]
		);
	});
	it('fence every report of a proxy that has no owner yet', () => {
		const report = { url: peerUrl, subscriptionUrl: failedUrl, assignment: 4 };
		assert.strictEqual(isRetiredSessionReport({ assignment: 1 }, report, { onMain: false }), true);
	});
});

describe('retireProxy', () => {
	afterEach(() => proxyOwners.clear());

	it('drops the record, which fences its reports, and has its live owner close it without touching status', () => {
		const owner = worker(2);
		const node = failedNode(worker(5));
		proxyOwners.set(proxyOwnerKey('data', peerUrl, node), { worker: owner, onMain: false, assignment: 3 });
		retireProxy('data', peerUrl, node, [owner]);
		assert.strictEqual(proxyOwners.size, 0);
		assert.deepStrictEqual(owner.messages, [
			{ type: 'unsubscribe-from-node', database: 'data', url: peerUrl, nodes: [node], clearStatus: true },
		]);
		assert.strictEqual(node.worker.messages.length, 0, 'never the worker the shared node now names');
	});
	it('closes a main-thread proxy on the main thread', () => {
		const node = failedNode();
		proxyOwners.set(proxyOwnerKey('data', peerUrl, node), { onMain: true, assignment: 3 });
		const closed = [];
		retireProxy('data', peerUrl, node, [], (request) => closed.push(request));
		assert.strictEqual(closed.length, 1);
		assert.strictEqual(closed[0].url, peerUrl);
	});
	it('contains a main-thread close that rejects', async () => {
		const node = failedNode();
		proxyOwners.set(proxyOwnerKey('data', peerUrl, node), { onMain: true, assignment: 3 });
		retireProxy('data', peerUrl, node, [], () => Promise.reject(new Error('closed')));
		await new Promise((resolve) => setImmediate(resolve));
	});
	it('posts nothing to an owner that has exited', () => {
		const exited = worker(2);
		const node = failedNode();
		proxyOwners.set(proxyOwnerKey('data', peerUrl, node), { worker: exited, onMain: false, assignment: 3 });
		const closed = [];
		retireProxy('data', peerUrl, node, [], (request) => closed.push(request));
		assert.strictEqual(exited.messages.length, 0);
		assert.strictEqual(closed.length, 0);
		assert.strictEqual(proxyOwners.size, 0);
	});
	it('drops the record even when telling the owner throws', () => {
		const node = failedNode();
		const broken = { postMessage: () => assert.fail('port closed') };
		proxyOwners.set(proxyOwnerKey('data', peerUrl, node), { worker: broken, onMain: false, assignment: 3 });
		retireProxy('data', peerUrl, node, [broken]);
		assert.strictEqual(proxyOwners.size, 0);
	});
});

describe('the stalled-owner and silent-proxy paths read the owner record', () => {
	afterEach(() => proxyOwners.clear());

	it('retire with a stalled primary only the proxies its worker runs', () => {
		const stalled = worker(1);
		const node = failedNode(worker(5));
		const entry = { worker: stalled, nodes: [{ name: 'peer', url: peerUrl }, node] };
		const onRecord = stalledOwnerRetirements(entry, 'data', peerUrl, 'peer', () => stalled);
		assert.deepStrictEqual(onRecord.proxies, [node]);
		const elsewhere = stalledOwnerRetirements(entry, 'data', peerUrl, 'peer', () => worker(9));
		assert.deepStrictEqual(elsewhere.proxies, []);
	});
	it('find a proxy whose recorded worker left the pool though the shared node names a healthy one', () => {
		const healthy = worker(5);
		const stalled = worker(2);
		const node = failedNode(healthy);
		const entry = { url: peerUrl, nodes: [{ name: 'peer', url: peerUrl }, node] };
		const map = new Map([[peerUrl, new Map([['data', entry]])]]);
		assert.deepStrictEqual(findSilentProxies(map, [healthy], [healthy, stalled]), [], 'node.worker alone misses it');
		assert.deepStrictEqual(
			findSilentProxies(map, [healthy], [healthy, stalled], () => stalled),
			[{ entry, database: 'data', node, live: true }]
		);
	});
});

describe('removeRestoredNodeFromFailoverEntry with owner records', () => {
	afterEach(() => proxyOwners.clear());

	it('tears the proxy down on its recorded owner and drops the record', () => {
		const owner = worker(2);
		const node = failedNode(worker(5));
		const entry = { url: peerUrl, nodes: [{ name: 'peer', url: peerUrl }, node] };
		proxyOwners.set(proxyOwnerKey('data', peerUrl, node), { worker: owner, onMain: false, assignment: 3 });
		removeRestoredNodeFromFailoverEntry(entry, { name: 'failed' }, 'data');
		assert.strictEqual(owner.messages.length, 1);
		assert.strictEqual(node.worker.messages.length, 0);
		assert.strictEqual(proxyOwners.size, 0);
		assert.deepStrictEqual(entry.nodes, [{ name: 'peer', url: peerUrl }]);
	});
	it('keeps the record and the listing when the teardown throws, so the next restore retries', () => {
		const node = failedNode();
		const broken = { postMessage: () => assert.fail('port closed') };
		const entry = { url: peerUrl, nodes: [{ name: 'peer', url: peerUrl }, node] };
		proxyOwners.set(proxyOwnerKey('data', peerUrl, node), { worker: broken, onMain: false, assignment: 3 });
		removeRestoredNodeFromFailoverEntry(entry, { name: 'failed' }, 'data');
		assert.strictEqual(entry.nodes.length, 2);
		assert.strictEqual(proxyOwners.size, 1);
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

describe('planHostedProxyMoves', () => {
	const target = { name: 'd', entry: { nodes: [{ name: 'd' }, { name: 'x' }] } };

	it('places each hosted proxy through the next relay', () => {
		const a = { name: 'a' };
		assert.deepStrictEqual(planHostedProxyMoves([a], target, 1000), [a]);
	});
	it('skips an origin this node no longer wants', () => {
		const relay = { name: 'r', entry: { nodes: [{ name: 'r' }] } };
		const kept = { name: 'a' };
		const dropped = { name: 'b' };
		assert.deepStrictEqual(
			planHostedProxyMoves([kept, dropped], relay, Date.now(), (node) => node !== dropped),
			[kept]
		);
	});
	it('places none when there is no relay to go to', () => {
		assert.deepStrictEqual(planHostedProxyMoves([{ name: 'a' }], undefined, 1000), []);
	});
	it('skips the relay’s own origin, an expired one, and one the relay already carries', () => {
		const live = { name: 'a', endTime: 2000 };
		const hosted = [{ name: 'd' }, { name: 'e', endTime: 500 }, { name: 'x' }, live];
		assert.deepStrictEqual(planHostedProxyMoves(hosted, target, 1000), [live]);
	});
});

describe('paceProxyMove', () => {
	it('runs a move at once when the queue is idle, and spaces the next ones after it', () => {
		let next = 0;
		const delays = [];
		for (let i = 0; i < 3; i++) {
			const paced = paceProxyMove(1000, next);
			delays.push(paced.delay);
			next = paced.nextFreeAt;
		}
		assert.deepStrictEqual(delays, [0, 50, 100]);
	});
	it('carries the spacing into a later tick that comes before the queue drains', () => {
		const first = paceProxyMove(1000, 0);
		const second = paceProxyMove(1000, first.nextFreeAt);
		assert.deepStrictEqual(paceProxyMove(1020, second.nextFreeAt), { delay: 80, nextFreeAt: 1150 });
	});
	it('starts afresh once the queue has drained', () => {
		assert.deepStrictEqual(paceProxyMove(5000, 1100), { delay: 0, nextFreeAt: 5050 });
	});
});
