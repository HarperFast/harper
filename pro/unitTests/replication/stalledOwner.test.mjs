/**
 * A replication worker whose event loop stopped turning over is treated like one that exited (harper#4923):
 * it leaves the pool subscriptions are placed on and dispatched to, its entries are flagged stale so the
 * existing rebind runs, its truth is stamped with a distinct code, and once it yields again its late
 * reports cannot move the entry its replacement now owns.
 */
import assert from 'node:assert';
import { getSubscriptionConnectionKey } from '#src/pro/replication/replicator';
import {
	isWorkerSilent,
	replicationWorkers,
	WORKER_SILENCE_THRESHOLD_MS,
} from '#src/pro/replication/replicationWorkers';
import { setActiveWorkerPools } from '#src/server/threads/workerPools';
import {
	confirmSilentWorkers,
	dispatchSubscriptionRequest,
	findSilentProxies,
	recordProxyWorker,
	retireProxy,
	retireHostedProxies,
	canRelayFailover,
	withHostedProxies,
	findStaleNodeUrls,
	hasDeadOwner,
	isRetiredSessionReport,
	awaitsOwnReport,
	isSuppressedSilentReDrive,
	noteOwnReport,
	pendingSelfCatchupNode,
	poolMinusSilent,
	reconcileEntryWithTruth,
	stalledOwnerRetirements,
	trustWorkerSilence,
} from '#src/pro/replication/subscriptionManager';
import {
	CONNECTION_STATE_CONNECTED,
	CONNECTION_STATE_POSITION,
	deriveConnectionTruth,
	LAST_ERROR_CODE_POSITION,
	LAST_LIVENESS_TIME_POSITION,
	stampWorkerExitDown,
	WORKER_EXIT_ERROR_CODE,
	WORKER_STALLED_ERROR_CODE,
} from '#src/pro/replication/replicationConnection';
import { REPLICATION_SHARED_STATUS_SLOTS } from '#src/pro/replication/knownNodes';

const NOW = 1_700_000_000_000;
const reporting = (threadId, ago = 1_000) => ({ name: 'http', threadId, resources: { updated: NOW - ago } });
const silent = (threadId) => reporting(threadId, WORKER_SILENCE_THRESHOLD_MS);
const unreported = (threadId, startedAgo) => ({ name: 'http', threadId, startedAt: NOW - startedAgo });

describe('isWorkerSilent', () => {
	it('is false for a worker that reported within the threshold', () => {
		assert.strictEqual(isWorkerSilent(reporting(1, WORKER_SILENCE_THRESHOLD_MS - 1), NOW), false);
	});
	it('is true once a report is a whole threshold old', () => {
		assert.strictEqual(isWorkerSilent(silent(1), NOW), true);
	});
	it('reads a worker that never reported from its start time', () => {
		assert.strictEqual(isWorkerSilent(unreported(1, 1_000), NOW), false);
		assert.strictEqual(isWorkerSilent(unreported(1, WORKER_SILENCE_THRESHOLD_MS), NOW), true);
	});
	it('is false for a worker object with neither a report nor a start time', () => {
		assert.strictEqual(isWorkerSilent({ name: 'http', threadId: 1 }, NOW), false);
	});
});

// The production two-tick confirmation: silent(worker) by object identity.
const confirm = (liveWorkers, previouslySilent, trusted = true) =>
	confirmSilentWorkers({ liveWorkers, previouslySilent, now: NOW, trusted, isSilent: isWorkerSilent });

describe('confirmSilentWorkers', () => {
	it('confirms nothing on the first silent tick, only on the second', () => {
		const stalled = silent(1);
		const live = reporting(2);
		const first = confirm([stalled, live], []);
		assert.deepStrictEqual(first.silentNow, [stalled]);
		assert.deepStrictEqual(first.confirmed, []);
		const second = confirm([stalled, live], first.silentNow);
		assert.deepStrictEqual(second.confirmed, [stalled]);
	});
	it('restarts the count when a worker reports in between', () => {
		const stalled = silent(1);
		assert.deepStrictEqual(confirm([stalled], [reporting(1)]).confirmed, []);
	});
	it('confirms nothing on an untrusted tick and clears the previous observation', () => {
		const stalled = silent(1);
		const result = confirm([stalled], [stalled], false);
		assert.deepStrictEqual(result.silentNow, []);
		assert.deepStrictEqual(result.confirmed, []);
	});
});

describe('poolMinusSilent', () => {
	it('is the whole pool while nothing is silent', () => {
		const pool = [reporting(1), reporting(2)];
		assert.deepStrictEqual(poolMinusSilent(pool, []), pool);
	});
	it('leaves out the silent members while another is responsive', () => {
		const stalled = silent(1);
		const live = reporting(2);
		assert.deepStrictEqual(poolMinusSilent([stalled, live], [stalled]), [live]);
	});
	it('keeps the whole pool when every member is silent, so nothing is unsubscribed with nowhere to go', () => {
		const pool = [silent(1), silent(2)];
		assert.deepStrictEqual(poolMinusSilent(pool, pool), pool);
	});
});

describe('isSuppressedSilentReDrive (harper#4923 Expected item 2)', () => {
	it('suppresses the re-drive to a confirmed-silent sole owner the pool had to keep', () => {
		const sole = silent(1);
		const confirmed = confirm([sole], [sole]).confirmed;
		const pool = poolMinusSilent([sole], confirmed);
		assert.deepStrictEqual(pool, [sole]);
		assert.strictEqual(isSuppressedSilentReDrive(sole, confirmed, pool), true);
	});

	it('does not suppress a multi-worker silent owner — the pool drops it and the stale path relocates it', () => {
		const stalled = silent(1);
		const live = reporting(2);
		const confirmed = confirm([stalled, live], [stalled]).confirmed;
		const pool = poolMinusSilent([stalled, live], confirmed);
		assert.deepStrictEqual(pool, [live]);
		assert.strictEqual(isSuppressedSilentReDrive(stalled, confirmed, pool), false);
	});

	it('suppresses every owner when all workers are silent, since the whole pool is kept', () => {
		const w1 = silent(1);
		const w2 = silent(2);
		const confirmed = confirm([w1, w2], [w1, w2]).confirmed;
		const pool = poolMinusSilent([w1, w2], confirmed);
		assert.deepStrictEqual(pool, [w1, w2]);
		assert.strictEqual(isSuppressedSilentReDrive(w1, confirmed, pool), true);
		assert.strictEqual(isSuppressedSilentReDrive(w2, confirmed, pool), true);
	});

	it('never suppresses a responsive owner', () => {
		const stalled = silent(1);
		const live = reporting(2);
		const confirmed = confirm([stalled, live], [stalled]).confirmed;
		assert.strictEqual(isSuppressedSilentReDrive(live, confirmed, poolMinusSilent([stalled, live], confirmed)), false);
	});

	it('suppresses nothing while no owner is confirmed silent', () => {
		const live = reporting(2);
		const confirmed = confirm([live], []).confirmed;
		assert.strictEqual(isSuppressedSilentReDrive(live, confirmed, poolMinusSilent([live], confirmed)), false);
	});
});

// The dedicated `replication` pool (replication.threads, harper-pro#983) narrows the candidate set the
// silence relocation runs over: while the pool is active, replicationWorkers() returns only its members and
// never the HTTP workers, which do not own the replication port. These cases pin that production boundary to
// the relocation path — a silent pool member is replaced by a healthy one, and a sole silent member is
// suppressed rather than spilled onto an HTTP worker (harper#4923).
describe('a silent owner on the dedicated replication pool (replication.threads)', () => {
	const pooled = (threadId, ago = 1_000) => ({ name: 'replication', threadId, resources: { updated: NOW - ago } });
	const silentPooled = (threadId) => pooled(threadId, WORKER_SILENCE_THRESHOLD_MS);

	beforeEach(() => setActiveWorkerPools(['replication']));
	afterEach(() => setActiveWorkerPools([]));

	it('relocates a silent pool member to a healthy pool member, leaving the HTTP workers out', () => {
		const http = reporting(1);
		const stalled = silentPooled(2);
		const live = pooled(3);
		const liveWorkers = replicationWorkers([http, stalled, live]);
		assert.deepStrictEqual(liveWorkers, [stalled, live]);
		const confirmed = confirm(liveWorkers, [stalled]).confirmed;
		const pool = poolMinusSilent(liveWorkers, confirmed);
		assert.deepStrictEqual(pool, [live]);
		assert.strictEqual(hasDeadOwner({ worker: stalled }, pool), true);
		assert.strictEqual(isSuppressedSilentReDrive(stalled, confirmed, pool), false);
	});

	it('suppresses the re-drive to a sole silent pool member instead of spilling onto an HTTP worker', () => {
		const http = reporting(1);
		const sole = silentPooled(2);
		const liveWorkers = replicationWorkers([http, sole]);
		assert.deepStrictEqual(liveWorkers, [sole]);
		const confirmed = confirm(liveWorkers, [sole]).confirmed;
		const pool = poolMinusSilent(liveWorkers, confirmed);
		assert.deepStrictEqual(pool, [sole]);
		assert.strictEqual(isSuppressedSilentReDrive(sole, confirmed, pool), true);
	});
});

describe('trustWorkerSilence', () => {
	it('trusts silence before the first reconcile tick and while ticks keep their cadence', () => {
		assert.strictEqual(trustWorkerSilence(undefined, NOW), true);
		assert.strictEqual(trustWorkerSilence(NOW - 5_000, NOW), true);
	});
	it('stops trusting once the gap exceeds two reconcile intervals, well below the silence threshold', () => {
		// The reconcile runs every 5s, so a gap past ~10s means the main thread missed ticks; a 15s gap is
		// under the 30s silence threshold yet already leaves healthy workers reading silent.
		assert.strictEqual(trustWorkerSilence(NOW - 15_000, NOW), false);
		assert.strictEqual(trustWorkerSilence(NOW - WORKER_SILENCE_THRESHOLD_MS, NOW), false);
	});
});

describe('a confirmed-silent owner through the stale-worker path', () => {
	const stalled = silent(1);
	const live = reporting(2);
	// The responsive pool a second silent tick produces, as reconcile would compute it.
	const pool = poolMinusSilent([stalled, live], confirm([stalled, live], [stalled]).confirmed);
	const connections = new Map([
		['ws://a:9933', new Map([['data', { worker: stalled, nodes: [{ name: 'a' }] }]])],
		['ws://b:9933', new Map([['data', { worker: live, nodes: [{ name: 'b' }] }]])],
	]);

	it('is a dead owner against the responsive pool and a live one against the raw pool', () => {
		assert.strictEqual(hasDeadOwner({ worker: stalled }, pool), true);
		assert.strictEqual(hasDeadOwner({ worker: live }, pool), false);
		assert.strictEqual(hasDeadOwner({ worker: stalled }, replicationWorkers([stalled, live])), false);
	});

	it('flags only the silent owner’s peer as stale', () => {
		assert.deepStrictEqual([...findStaleNodeUrls(connections, pool)], ['ws://a:9933']);
	});

	it('flags nothing while every worker is silent', () => {
		const both = [silent(1), silent(2)];
		const allSilentPool = poolMinusSilent(both, confirm(both, both).confirmed);
		const allSilent = new Map([['ws://a:9933', new Map([['data', { worker: both[0], nodes: [{ name: 'a' }] }]])]]);
		assert.deepStrictEqual([...findStaleNodeUrls(allSilent, allSilentPool)], []);
	});

	it('defers a setup for an entry the silent owner still holds instead of posting into its queue', () => {
		const posted = [];
		stalled.postMessage = (message) => posted.push(message);
		assert.strictEqual(
			dispatchSubscriptionRequest({ worker: stalled }, { id: 1 }, pool, false, () => {}),
			'deferred'
		);
		assert.deepStrictEqual(posted, []);
	});
});

describe('stampWorkerExitDown', () => {
	function connectedStatus() {
		const status = new Float64Array(REPLICATION_SHARED_STATUS_SLOTS);
		status[CONNECTION_STATE_POSITION] = CONNECTION_STATE_CONNECTED;
		status[LAST_LIVENESS_TIME_POSITION] = NOW - 1_000;
		return status;
	}
	it('stamps the worker-exit code by default', () => {
		const status = connectedStatus();
		assert.strictEqual(stampWorkerExitDown(status, NOW), true);
		assert.strictEqual(status[LAST_ERROR_CODE_POSITION], WORKER_EXIT_ERROR_CODE);
	});
	it('stamps the stalled-worker code when asked, which is distinct and outside the close-code space', () => {
		const status = connectedStatus();
		assert.strictEqual(stampWorkerExitDown(status, NOW, WORKER_STALLED_ERROR_CODE), true);
		assert.strictEqual(status[LAST_ERROR_CODE_POSITION], WORKER_STALLED_ERROR_CODE);
		assert.notStrictEqual(WORKER_STALLED_ERROR_CODE, WORKER_EXIT_ERROR_CODE);
		assert.ok(WORKER_STALLED_ERROR_CODE > 65535);
	});
});

describe('isRetiredSessionReport', () => {
	it('rejects a report carrying another assignment than the entry’s', () => {
		assert.strictEqual(isRetiredSessionReport({ assignment: 7 }, { assignment: 6 }), true);
	});
	it('accepts the live owner’s report', () => {
		assert.strictEqual(isRetiredSessionReport({ assignment: 7 }, { assignment: 7 }), false);
	});
	it('accepts a main-thread correction, which carries no assignment', () => {
		assert.strictEqual(isRetiredSessionReport({ assignment: 7 }, { url: 'ws://a:9933' }), false);
	});
	it('accepts every report for an entry that has no assignment, and for no entry at all', () => {
		assert.strictEqual(isRetiredSessionReport({}, { assignment: 6 }), false);
		assert.strictEqual(isRetiredSessionReport(undefined, { assignment: 6 }), false);
	});
});

describe('stalledOwnerRetirements', () => {
	const stalled = { threadId: 2 };
	const other = { threadId: 3 };
	const B = { name: 'b', url: 'wss://b:9933' };
	const proxied = (name, worker) => {
		const node = { name, url: `wss://${name}:9933` };
		Object.defineProperty(node, 'worker', { value: worker, configurable: true });
		return node;
	};
	it('also retires a failover proxy the stalled owner holds, under the key its subscribe cached it by', () => {
		const A = proxied('a', stalled);
		const { messages, proxies } = stalledOwnerRetirements({ worker: stalled, nodes: [B, A] }, 'data', B.url, 'b');
		assert.deepStrictEqual(proxies, [A]);
		assert.strictEqual(messages.length, 2);
		assert.ok(messages.every((message) => message.clearStatus === true));
		// connectToNextWorker's subscribe for A through B: url is the connecting peer, nodes[0] the proxied node
		const proxySubscribe = { url: B.url, nodes: [A] };
		assert.strictEqual(
			getSubscriptionConnectionKey(messages[1].url, messages[1].nodes[0].url),
			getSubscriptionConnectionKey(proxySubscribe.url, proxySubscribe.nodes[0].url)
		);
		assert.notStrictEqual(
			getSubscriptionConnectionKey(messages[0].url, messages[0].nodes[0].url),
			getSubscriptionConnectionKey(proxySubscribe.url, proxySubscribe.nodes[0].url)
		);
	});
	it('leaves a proxy on another worker alone', () => {
		const { messages, proxies } = stalledOwnerRetirements(
			{ worker: stalled, nodes: [B, proxied('a', other)] },
			'data',
			B.url,
			'b'
		);
		assert.deepStrictEqual(proxies, []);
		assert.strictEqual(messages.length, 1);
	});
});

describe('findSilentProxies', () => {
	const healthy = { threadId: 1 };
	const stalled = { threadId: 2 };
	const B = { name: 'b', url: 'wss://b:9933' };
	const proxied = (name, worker) => {
		const node = { name, url: `wss://${name}:9933` };
		if (worker) Object.defineProperty(node, 'worker', { value: worker, configurable: true });
		return node;
	};
	const map = (entry) => new Map([[B.url, new Map([['data', entry]])]]);
	it('finds a proxy on a silent worker even while its host entry’s primary is on a healthy one', () => {
		const A = proxied('a', stalled);
		const entry = { worker: healthy, url: B.url, nodes: [B, A] };
		assert.deepStrictEqual(findSilentProxies(map(entry), [healthy], [healthy, stalled]), [
			{ entry, database: 'data', node: A, live: true },
		]);
	});
	it('finds a proxy whose worker left the pool without its exit handler running, to be placed again unretired', () => {
		const gone = { threadId: 3 };
		const A = proxied('a', gone);
		const entry = { worker: healthy, url: B.url, nodes: [B, A] };
		assert.deepStrictEqual(findSilentProxies(map(entry), [healthy], [healthy]), [
			{ entry, database: 'data', node: A, live: false },
		]);
	});
	it('finds a proxy left with no worker, whose worker exited or whose placement found an empty pool', () => {
		const C = proxied('c');
		const entry = { worker: healthy, url: B.url, nodes: [B, C] };
		assert.deepStrictEqual(findSilentProxies(map(entry), [healthy], [healthy]), [
			{ entry, database: 'data', node: C, live: false },
		]);
	});
	it('leaves every proxy alone while the pool is empty, as on a single-threaded node', () => {
		const entry = { worker: undefined, url: B.url, nodes: [B, proxied('c')] };
		assert.deepStrictEqual(findSilentProxies(map(entry), [], []), []);
	});
	it('skips an entry this node unsubscribed from', () => {
		const entry = { worker: healthy, url: B.url, nodes: [B, proxied('a', stalled)], unsubscribed: true };
		assert.deepStrictEqual(findSilentProxies(map(entry), [healthy], [healthy, stalled]), []);
	});
	it('ignores the primary, proxies on responsive workers, and every proxy while the whole pool is kept', () => {
		const entry = { worker: stalled, url: B.url, nodes: [B, proxied('a', healthy)] };
		assert.deepStrictEqual(findSilentProxies(map(entry), [healthy], [healthy, stalled]), []);
		const onStalled = { worker: healthy, url: B.url, nodes: [B, proxied('a', stalled)] };
		assert.deepStrictEqual(findSilentProxies(map(onStalled), [healthy, stalled], [healthy, stalled]), []);
	});
});

describe('recordProxyWorker', () => {
	const worker = { threadId: 4 };
	it('records the worker a subscribe was posted to, without making it enumerable', () => {
		const node = { name: 'a' };
		recordProxyWorker(node, 'worker', worker);
		assert.strictEqual(node.worker, worker);
		assert.deepStrictEqual(Object.keys(node), ['name']);
	});
	it('records none for a dropped placement, so the reconcile places the proxy again', () => {
		const node = { name: 'a' };
		recordProxyWorker(node, 'worker', { threadId: 2 });
		recordProxyWorker(node, 'deferred', worker);
		assert.strictEqual(node.worker, undefined);
		assert.deepStrictEqual(
			findSilentProxies(
				new Map([['wss://b:9933', new Map([['data', { url: 'wss://b:9933', nodes: [{ name: 'b' }, node] }]])]]),
				[worker],
				[worker]
			).length,
			1
		);
	});
});

describe('retireProxy', () => {
	const B = { name: 'b', url: 'wss://b:9933' };
	const posting = (threadId) => {
		const posted = [];
		return { threadId, posted, postMessage: (message) => posted.push(message) };
	};
	const on = (worker) => {
		const node = { name: 'a', url: 'wss://a:9933' };
		recordProxyWorker(node, 'worker', worker);
		return node;
	};
	it('forgets the retired worker, so a move that then fails is placed again once that worker resumes', () => {
		const W1 = posting(2);
		const W2 = { threadId: 3 };
		const A = on(W1);
		const entry = { worker: W2, url: B.url, nodes: [B, A] };
		retireProxy('data', B.url, A, true);
		assert.strictEqual(W1.posted[0].type, 'unsubscribe-from-node');
		assert.strictEqual(W1.posted[0].nodes[0], A);
		// connectToNextWorker throws here, then W1 drains the drop and reports again, rejoining the pool
		assert.strictEqual(A.worker, undefined);
		const found = findSilentProxies(new Map([[B.url, new Map([['data', entry]])]]), [W1, W2], [W1, W2]);
		assert.deepStrictEqual(found, [{ entry, database: 'data', node: A, live: false }]);
	});
	it('keeps the record when the drop cannot be sent, since that worker still runs the session', () => {
		const W1 = {
			threadId: 2,
			postMessage() {
				throw new Error('port closed');
			},
		};
		const A = on(W1);
		assert.throws(() => retireProxy('data', B.url, A, true), /port closed/);
		assert.strictEqual(A.worker, W1);
	});
	it('retires a proxy no live worker holds on the main thread', async () => {
		const requests = [];
		const A = on({ threadId: 5 });
		retireProxy('data', B.url, A, false, async (request) => void requests.push(request));
		await Promise.resolve();
		assert.deepStrictEqual(requests, [
			{ type: 'unsubscribe-from-node', database: 'data', url: B.url, nodes: [A], clearStatus: true },
		]);
		assert.strictEqual(A.worker, undefined);
	});
	it('unsubscribes on the main thread a proxy with no worker, as a single-threaded node runs it there', () => {
		const requests = [];
		const A = { name: 'a', url: 'wss://a:9933' };
		recordProxyWorker(A, 'main');
		retireProxy('data', B.url, A, !!A.worker, async (request) => void requests.push(request));
		assert.deepStrictEqual(requests, [
			{ type: 'unsubscribe-from-node', database: 'data', url: B.url, nodes: [A], clearStatus: true },
		]);
	});
	it('contains a main-thread unsubscribe that rejects', async () => {
		const A = { name: 'a', url: 'wss://a:9933' };
		retireProxy('data', B.url, A, false, () => Promise.reject(new Error('closed')));
		await new Promise((resolve) => setImmediate(resolve));
	});
});

describe('retireHostedProxies', () => {
	const B = { name: 'b', url: 'wss://b:9933' };
	const posting = (threadId) => {
		const posted = [];
		return { threadId, posted, postMessage: (message) => posted.push(message) };
	};
	const on = (name, worker) => {
		const node = { name, url: `wss://${name}:9933` };
		if (worker) recordProxyWorker(node, 'worker', worker);
		return node;
	};
	it('drops every proxy through a host this node unsubscribes from, on the worker that holds it', async () => {
		const W1 = posting(2);
		const W2 = posting(3);
		const mainThread = [];
		const A = on('a', W1);
		const C = on('c', W2);
		const D = on('d'); // a main-thread session
		const { nodes, dropped } = retireHostedProxies(
			[B, A, C, D],
			'data',
			B.url,
			[W1, W2],
			undefined,
			async (r) => void mainThread.push(r)
		);
		await Promise.resolve();
		assert.deepStrictEqual(nodes, [B]);
		assert.deepStrictEqual(dropped, [A, C, D]);
		assert.deepStrictEqual(
			W1.posted.map((m) => m.nodes[0]),
			[A]
		);
		assert.deepStrictEqual(
			W2.posted.map((m) => m.nodes[0]),
			[C]
		);
		assert.deepStrictEqual(
			mainThread.map((m) => m.nodes[0]),
			[D]
		);
		assert.ok([A, C, D].every((node) => node.worker === undefined));
	});
	it('drops the proxies of a stale host on other workers, and does not tell a stalled owner twice', () => {
		const stalled = posting(2);
		const W2 = posting(3);
		const A = on('a', stalled);
		const C = on('c', W2);
		const { messages, proxies } = stalledOwnerRetirements({ worker: stalled, nodes: [B, A, C] }, 'data', B.url, 'b');
		for (const message of messages) stalled.postMessage(message);
		const { dropped } = retireHostedProxies([B, A, C], 'data', B.url, [stalled, W2], proxies);
		assert.strictEqual(stalled.posted.length, 2);
		assert.deepStrictEqual(
			W2.posted.map((m) => m.nodes[0]),
			[C]
		);
		assert.deepStrictEqual(dropped, [A, C]);
	});
	it('keeps a proxy whose drop could not be sent on the host, for the next update to retry', () => {
		const broken = {
			threadId: 2,
			postMessage() {
				throw new Error('port closed');
			},
		};
		const W2 = posting(3);
		const A = on('a', broken);
		const C = on('c', W2);
		const { nodes, dropped } = retireHostedProxies([B, A, C], 'data', B.url, [broken, W2]);
		assert.deepStrictEqual(nodes, [B, A]);
		assert.deepStrictEqual(dropped, [C]);
		assert.strictEqual(A.worker, broken);
	});
	it('drops nothing for a host with no proxies or no entry', () => {
		assert.deepStrictEqual(retireHostedProxies([B], 'data', B.url, []), { nodes: [B], dropped: [] });
		assert.deepStrictEqual(retireHostedProxies(undefined, 'data', B.url, []), { nodes: undefined, dropped: [] });
	});
});

describe('canRelayFailover', () => {
	const entry = (fields) => ({ nodes: [{ name: 'b', shard: 1 }], ...fields });
	it('relays through a connected entry of the same shard', () => {
		assert.strictEqual(canRelayFailover(entry({}), 1), true);
	});
	it('never relays through a host this node unsubscribed from, though it reports connected until its close lands', () => {
		assert.strictEqual(canRelayFailover(entry({ unsubscribed: true }), 1), false);
	});
	it('skips a missing, disconnected or other-shard entry', () => {
		assert.strictEqual(canRelayFailover(undefined, 1), false);
		assert.strictEqual(canRelayFailover(entry({ connected: false }), 1), false);
		assert.strictEqual(canRelayFailover(entry({}), 2), false);
	});
});

describe('withHostedProxies', () => {
	const worker = { threadId: 1 };
	const proxy = (name) => {
		const node = { name };
		Object.defineProperty(node, 'worker', { value: worker, configurable: true });
		return node;
	};
	it('keeps the proxies an entry hosts after a refreshed primary payload', () => {
		const A = proxy('a');
		const fresh = [{ name: 'b', replicates: true }];
		assert.deepStrictEqual(withHostedProxies(fresh, [{ name: 'b' }, A]), [fresh[0], A]);
	});
	it('returns the payload itself when nothing is hosted, and drops a proxy for a node the payload now names', () => {
		const fresh = [{ name: 'b' }];
		assert.strictEqual(withHostedProxies(fresh, [{ name: 'old-b' }]), fresh);
		assert.strictEqual(withHostedProxies(fresh, undefined), fresh);
		assert.strictEqual(withHostedProxies(fresh, [{ name: 'old-b' }, proxy('b')]), fresh);
	});
	it('keeps a proxy with no worker: a main-thread session, or one waiting to be placed again', () => {
		const C = { name: 'c' };
		assert.deepStrictEqual(withHostedProxies([{ name: 'b' }], [{ name: 'b' }, C]), [{ name: 'b' }, C]);
	});
});

describe('a replacement whose retired owner writes the shared buffer before draining its unsubscribe', () => {
	// The retired owner's pong, handshake or received record can run before its unsubscribe-from-node does,
	// stamping CONNECTED over the stalled-worker DOWN while the replacement's setup is still armed.
	function replacementAfterDownCorrection() {
		const selfCatchupNode = { name: 'self', startTime: NOW - 60_000, endTime: NOW - 1_000, replicates: true };
		const entry = { assignment: 2, awaitingOwnReport: true, selfCatchupNode };
		const status = new Float64Array(REPLICATION_SHARED_STATUS_SLOTS);
		status[CONNECTION_STATE_POSITION] = CONNECTION_STATE_CONNECTED;
		status[LAST_LIVENESS_TIME_POSITION] = NOW - 1_000;
		stampWorkerExitDown(status, NOW, WORKER_STALLED_ERROR_CODE);
		assert.strictEqual(reconcileEntryWithTruth(entry, deriveConnectionTruth(status, NOW), NOW), 'down');
		status[CONNECTION_STATE_POSITION] = CONNECTION_STATE_CONNECTED;
		status[LAST_LIVENESS_TIME_POSITION] = NOW + 1_000;
		return { entry, status, selfCatchupNode };
	}

	it('does not up-correct from that write, so the setup still carries the self-catch-up range', () => {
		const { entry, status, selfCatchupNode } = replacementAfterDownCorrection();
		const later = NOW + 5_000;
		assert.strictEqual(reconcileEntryWithTruth(entry, deriveConnectionTruth(status, later), later), undefined);
		assert.strictEqual(entry.connected, false);
		assert.strictEqual(pendingSelfCatchupNode(entry), selfCatchupNode);
	});

	it('ignores a retired or main-thread report, and trusts the truth again once its own assignment reports', () => {
		const { entry, status } = replacementAfterDownCorrection();
		const later = NOW + 5_000;
		noteOwnReport(entry, { assignment: 1 });
		noteOwnReport(entry, { url: 'ws://a:9933' });
		assert.strictEqual(reconcileEntryWithTruth(entry, deriveConnectionTruth(status, later), later), undefined);
		noteOwnReport(entry, { assignment: 2 });
		assert.strictEqual(reconcileEntryWithTruth(entry, deriveConnectionTruth(status, later), later), 'up');
	});

	it('carries the wait to a further replacement made before the first one connected', () => {
		assert.strictEqual(awaitsOwnReport({ awaitingOwnReport: true }, false), true);
		assert.strictEqual(awaitsOwnReport({}, true), true);
		assert.strictEqual(awaitsOwnReport({}, false), false);
	});

	it('leaves an entry that replaced no live owner up-correctable', () => {
		const entry = { assignment: 3, connected: false };
		const status = new Float64Array(REPLICATION_SHARED_STATUS_SLOTS);
		status[CONNECTION_STATE_POSITION] = CONNECTION_STATE_CONNECTED;
		status[LAST_LIVENESS_TIME_POSITION] = NOW - 1_000;
		assert.strictEqual(reconcileEntryWithTruth(entry, deriveConnectionTruth(status, NOW), NOW), 'up');
	});
});
