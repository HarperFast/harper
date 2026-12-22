/**
 * A replication worker whose event loop stopped turning over is treated like one that exited (harper#4923):
 * it leaves the pool subscriptions are placed on and dispatched to, its entries are flagged stale so the
 * existing rebind runs, its truth is stamped with a distinct code, and once it yields again its late
 * reports cannot move the entry its replacement now owns.
 */
import assert from 'node:assert';
import { createRequire } from 'node:module';
import { once } from 'node:events';
import { WebSocketServer } from 'ws';
import { getSubscriptionConnectionKey, subscribeToNode, unsubscribeFromNode } from '#src/pro/replication/replicator';
import {
	isWorkerSilent,
	replicationWorkers,
	WORKER_SILENCE_THRESHOLD_MS,
} from '#src/pro/replication/replicationWorkers';
import { setActiveWorkerPools } from '#src/server/threads/workerPools';
import {
	confirmSilentWorkers,
	createPlacementPool,
	createSilenceTracker,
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
	NodeReplicationConnection,
	stampWorkerExitDown,
	WORKER_EXIT_ERROR_CODE,
	WORKER_STALLED_ERROR_CODE,
} from '#src/pro/replication/replicationConnection';
import { REPLICATION_SHARED_STATUS_SLOTS } from '#src/pro/replication/knownNodes';
import { reportedConnected } from '#src/pro/replication/clusterStatus';

const NOW = 1_700_000_000_000;
const reporting = (threadId, ago = 1_000) => ({
	name: 'http',
	threadId,
	resources: { receivedAtMonotonic: NOW - ago },
});
const silent = (threadId) => reporting(threadId, WORKER_SILENCE_THRESHOLD_MS);
const unreported = (threadId, startedAgo) => ({ name: 'http', threadId, startedAtMonotonic: NOW - startedAgo });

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
		const worker = silent(1);
		const first = confirm([worker], []);
		assert.deepStrictEqual(first.silentNow, [worker]);
		worker.resources.receivedAtMonotonic = NOW - 1_000;
		const mid = confirm([worker], first.silentNow);
		assert.deepStrictEqual(mid.silentNow, []);
		worker.resources.receivedAtMonotonic = NOW - WORKER_SILENCE_THRESHOLD_MS;
		const third = confirm([worker], mid.silentNow);
		assert.deepStrictEqual(third.silentNow, [worker]);
		assert.deepStrictEqual(third.confirmed, []);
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
	const pooled = (threadId, ago = 1_000) => ({
		name: 'replication',
		threadId,
		resources: { receivedAtMonotonic: NOW - ago },
	});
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

// The session-holder reader runs placementPool for every forwarded record-lock RPC (recordLockRpc.ts).
describe('createPlacementPool', () => {
	function harness(members) {
		const inputs = { membership: 0, pools: [], confirmed: [], scans: 0 };
		const read = createPlacementPool({
			membership: () => inputs.membership,
			pools: () => inputs.pools,
			confirmed: () => inputs.confirmed,
			members: () => {
				inputs.scans++;
				return members.slice();
			},
		});
		return { inputs, read };
	}

	it('returns the same array without rescanning while nothing changed, healthy or during a stall', () => {
		const stalled = silent(1);
		const live = reporting(2);
		const { inputs, read } = harness([stalled, live]);
		const healthy = read();
		assert.deepStrictEqual(healthy, [stalled, live]);
		for (let i = 0; i < 1_000; i++) assert.strictEqual(read(), healthy);
		inputs.confirmed = [stalled];
		const responsive = read();
		assert.deepStrictEqual(responsive, [live]);
		for (let i = 0; i < 1_000; i++) assert.strictEqual(read(), responsive);
		assert.strictEqual(inputs.scans, 2);
	});

	it('recomputes when membership, the active pools or the confirmed set changes', () => {
		const members = [reporting(1), reporting(2)];
		const { inputs, read } = harness(members);
		read();
		members.pop();
		inputs.membership++;
		assert.deepStrictEqual(read(), [members[0]], 'an exited worker leaves at once');
		inputs.pools = ['replication'];
		read();
		inputs.confirmed = [];
		read();
		assert.strictEqual(inputs.scans, 4);
	});
});

describe('trustWorkerSilence', () => {
	it('trusts silence before the first reconcile tick and while ticks keep their cadence', () => {
		assert.strictEqual(trustWorkerSilence(undefined, NOW), true);
		assert.strictEqual(trustWorkerSilence(NOW - 5_000, NOW), true);
	});
	it('does not trust a tick that reads earlier than the one before it', () => {
		assert.strictEqual(trustWorkerSilence(NOW, NOW - 1), false);
		assert.strictEqual(trustWorkerSilence(NOW, NOW - 3_600_000), false);
	});
	it('stops trusting once the gap exceeds two reconcile intervals, well below the silence threshold', () => {
		// The reconcile runs every 5s, so a gap past ~10s means the main thread missed ticks; a 15s gap is
		// under the 30s silence threshold yet already leaves healthy workers reading silent.
		assert.strictEqual(trustWorkerSilence(NOW - 15_000, NOW), false);
		assert.strictEqual(trustWorkerSilence(NOW - WORKER_SILENCE_THRESHOLD_MS, NOW), false);
	});
});

// Report ages and ticks are monotonic, so only a main-thread stall opens a gap past two reconcile intervals
// between ticks (DESIGN item 10); the first case drives the same gap as a forward jump of the tick clock.
describe('silence tracking across a tick-clock jump and a main-thread stall', () => {
	const INTERVAL = 5_000; // subscriptionManager.ts RECONCILE_INTERVAL_MS
	function tracker() {
		const tracking = createSilenceTracker();
		return (liveWorkers, now) => {
			tracking.update(liveWorkers, now, true);
			return tracking.confirmed();
		};
	}
	const worker = (threadId, receivedAtMonotonic) => ({ name: 'http', threadId, resources: { receivedAtMonotonic } });

	it('confirms no healthy worker when the tick clock jumps forward past the silence threshold', () => {
		const tick = tracker();
		const healthy = [worker(1, NOW - 500), worker(2, NOW - 500)];
		const stalled = worker(3, NOW - 500);
		const pool = [...healthy, stalled];
		assert.deepStrictEqual(tick(pool, NOW), []);
		for (const w of healthy) w.resources.receivedAtMonotonic = NOW + INTERVAL - 500;
		assert.deepStrictEqual(tick(pool, NOW + INTERVAL), []);
		const step = 40_000;
		const stepped = NOW + 2 * INTERVAL + step;
		assert.ok(
			healthy.every((w) => isWorkerSilent(w, stepped)),
			'the step makes healthy workers read silent'
		);
		assert.deepStrictEqual(tick(pool, stepped), [], 'the tick after the step is not trusted');
		for (const w of healthy) w.resources.receivedAtMonotonic = stepped + INTERVAL - 500;
		assert.deepStrictEqual(tick(pool, stepped + INTERVAL), []);
		assert.deepStrictEqual(tick(pool, stepped + 2 * INTERVAL), [stalled], 'a really stalled worker still confirms');
	});

	it('confirms no healthy worker after a main-thread stall, even while its reports are still queued', () => {
		// Main blocks for 40s. The workers keep posting, but the reports sit unreceived, so their stamps stay put
		// across the late tick and the one after it. Two stale readings in a row would confirm on their own; the
		// untrusted lag tick restarts the count.
		const tick = tracker();
		const healthy = [worker(1, NOW - 500), worker(2, NOW - 500)];
		assert.deepStrictEqual(tick(healthy, NOW), []);
		const resumed = NOW + 40_000;
		assert.ok(
			healthy.every((w) => isWorkerSilent(w, resumed)),
			'the stall makes healthy workers read silent'
		);
		assert.deepStrictEqual(tick(healthy, resumed), [], 'the tick after the stall is not trusted');
		assert.ok(healthy.every((w) => isWorkerSilent(w, resumed + INTERVAL)));
		assert.deepStrictEqual(tick(healthy, resumed + INTERVAL), []);
		for (const w of healthy) w.resources.receivedAtMonotonic = resumed + INTERVAL + 10;
		assert.deepStrictEqual(tick(healthy, resumed + 2 * INTERVAL), []);
	});

	it('never confirms on an off-cadence update, however many run between ticks', () => {
		const tracking = createSilenceTracker();
		const stalled = worker(1, NOW - WORKER_SILENCE_THRESHOLD_MS);
		tracking.update([stalled], NOW, true);
		tracking.update([stalled], NOW + 100, false);
		tracking.update([stalled], NOW + 200, false);
		assert.deepStrictEqual(tracking.confirmed(), []);
		tracking.update([stalled], NOW + INTERVAL, true);
		assert.deepStrictEqual(tracking.confirmed(), [stalled]);
	});

	it('leaves no trusted gap long enough for a healthy worker to read silent', () => {
		// The longest trusted gap plus a missed 1s report interval stays under the threshold, so any lag that
		// could make a healthy worker read silent also makes the tick untrusted.
		assert.ok(2 * INTERVAL + 1_000 < WORKER_SILENCE_THRESHOLD_MS);
		assert.strictEqual(trustWorkerSilence(NOW, NOW + 2 * INTERVAL), true);
		assert.strictEqual(trustWorkerSilence(NOW, NOW + 2 * INTERVAL + 1), false);
	});

	it('relocates on schedule when the wall clock steps back an hour after the owner last reported', () => {
		const realDateNow = Date.now;
		const realPerformanceNow = performance.now;
		const tracking = createSilenceTracker();
		// Monotonic readings near the wall clock, so an age read off the stepped-back Date.now is an hour negative.
		const at = realDateNow();
		const stalled = worker(1, at - WORKER_SILENCE_THRESHOLD_MS);
		const healthy = worker(2, at - 500);
		try {
			performance.now = () => at;
			Date.now = () => realDateNow() - 3_600_000;
			assert.ok(isWorkerSilent(stalled), 'a backward wall-clock step leaves the report age intact');
			assert.ok(!isWorkerSilent(healthy));
			tracking.update([stalled, healthy], at, true);
			healthy.resources.receivedAtMonotonic = at + INTERVAL - 500;
			tracking.update([stalled, healthy], at + INTERVAL, true);
			assert.deepStrictEqual(tracking.confirmed(), [stalled], 'confirmed on the second tick, not an hour later');
		} finally {
			Date.now = realDateNow;
			performance.now = realPerformanceNow;
		}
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

describe('a placed connection’s reports against the retired-owner fence', () => {
	// The dist module object, whose report handlers the connection reads at call time.
	const subscriptionManager = createRequire(import.meta.url)('#src/pro/replication/subscriptionManager');
	const realConnect = NodeReplicationConnection.prototype.connect;
	const saved = {};
	let created;
	let reports;
	let requests;
	let caseId = 0;

	beforeEach(() => {
		created = [];
		reports = [];
		requests = [];
		// Stubbed, not real: subscribeToNode would otherwise dial an unreachable peer, and the report handlers
		// are only assigned by startOnMainThread.
		NodeReplicationConnection.prototype.connect = function () {
			created.push(this);
			return Promise.resolve();
		};
		for (const handler of ['connectedToNode', 'disconnectedFromNode']) {
			saved[handler] = subscriptionManager[handler];
			subscriptionManager[handler] = (report) => reports.push({ handler, ...report });
		}
	});
	afterEach(async () => {
		NodeReplicationConnection.prototype.connect = realConnect;
		try {
			for (const request of requests) await unsubscribeFromNode(request);
		} finally {
			Object.assign(subscriptionManager, saved);
		}
	});

	// A primary subscription: its node is the peer it dials. A different node would make it a proxied one.
	function place(assignment, url = `wss://fence-${++caseId}:9933`) {
		const request = {
			url,
			nodes: [{ url, name: url }],
			database: 'data',
			assignment,
		};
		subscribeToNode(request);
		requests.push(request);
		return created.at(-1);
	}

	function assertFenced(report) {
		assert.strictEqual(report.assignment, 6);
		assert.strictEqual(subscriptionManager.isRetiredSessionReport({ assignment: 7 }, report), true);
		assert.strictEqual(subscriptionManager.isRetiredSessionReport({ assignment: 6 }, report), false);
	}

	it('carries its placement’s assignment on a disconnect report', () => {
		const connection = place(6);
		connection.isConnected = true;
		connection.reportDisconnected(false);
		assert.deepStrictEqual(
			reports.map(({ handler }) => handler),
			['disconnectedFromNode']
		);
		assertFenced(reports[0]);
	});

	// The close reports asynchronously, so let it land while the handlers are still captured. 'close' alone
	// settles it: ws emits it after any 'error'.
	async function unsubscribeAndSettle(connection) {
		const socket = connection.socket;
		const closed =
			socket && socket.readyState !== socket.CLOSED
				? new Promise((resolve) => socket.once('close', resolve))
				: undefined;
		try {
			await unsubscribeFromNode(requests.at(-1));
			requests.pop();
		} finally {
			if (closed) {
				let timer;
				const timedOut = await Promise.race([
					closed.then(() => false),
					new Promise((resolve) => (timer = setTimeout(resolve, 2_000, true))),
				]);
				clearTimeout(timer);
				if (timedOut) {
					socket.terminate();
					await closed;
				}
			}
		}
	}

	it('carries its placement’s assignment on a connect report', async () => {
		const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
		try {
			await once(server, 'listening');
			const connection = place(6, `ws://127.0.0.1:${server.address().port}`);
			try {
				await realConnect.call(connection);
				const deadline = Date.now() + 2_000;
				while (!reports.some(({ handler }) => handler === 'connectedToNode')) {
					assert.ok(Date.now() < deadline, 'the connection did not report its connect edge');
					await new Promise((resolve) => setTimeout(resolve, 10));
				}
				assertFenced(reports.find(({ handler }) => handler === 'connectedToNode'));
			} finally {
				await unsubscribeAndSettle(connection);
			}
		} finally {
			for (const client of server.clients) client.terminate();
			server.close();
		}
	});
});

// harper#5328 item 1: the shared buffer records no owner, so cluster_status must not read a retiree's stamp
// as a connection its replacement opened.
describe('cluster_status for a replacement of a still-live owner', () => {
	it('reads down while the replacement awaits its own report, even with CONNECTED in the buffer', () => {
		const entry = { assignment: 7, awaitingOwnReport: awaitsOwnReport({}, true) };
		assert.strictEqual(reportedConnected(true, entry.awaitingOwnReport), false);
		noteOwnReport(entry, { assignment: 6 });
		assert.strictEqual(reportedConnected(true, entry.awaitingOwnReport), false, "the retiree's report lifts nothing");
		noteOwnReport(entry, { assignment: 7 });
		assert.strictEqual(reportedConnected(true, entry.awaitingOwnReport), true);
	});
	it('reads the buffer as before for an entry that replaced no live owner', () => {
		assert.strictEqual(reportedConnected(true, awaitsOwnReport({}, false) || undefined), true);
		assert.strictEqual(reportedConnected(false, undefined), false);
	});
});
