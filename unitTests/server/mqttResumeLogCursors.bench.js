/**
 * Benchmark: what a durable MQTT session's reconnect to the node that saved it costs when it resumes from its
 * position in each transaction log (harper#3790), on one wildcard QoS 1 topic that every session subscribes to. In
 * process, through the real sessions, table subscription and transaction logs; the other origin's writes are
 * applied as replication applies them. The same run on an earlier build measures a resume by key, or one that
 * replays the other origin from its checkpoint boundary.
 * Run via: npm run build && npx mocha unitTests/server/mqttResumeLogCursors.bench.js
 * MQTT_RESUME_BENCH_SESSIONS (comma list), _WINDOW (comma list: the other origin's messages each session took
 * and acknowledged before it saved its position), _BACKLOG (its messages that arrive below the position after the
 * save), _OTHER (its writes to another table of the database before the save, which a replay from a checkpoint
 * boundary reads and passes over), _AFTER (writes to that other table after the save, which every resume reads:
 * what a longer absence costs; this node's, or with _AFTER_PEER=1 the other origin's), _CHECKPOINT=0 (the other
 * origin's route is not certified, so the sessions hold no checkpoint, as on a cluster that has just formed).
 * MQTT_RESUME_BENCH_ENTRIES: the entries read in the second measurement, a log range with and without its
 * positions tracked.
 */
process.env.HARPER_SUBSCRIPTION_REAUTH_INTERVAL_MS ??= String(24 * 60 * 60 * 1000);
const { setTimeout: sleep } = require('node:timers/promises');
const { setupTestDBPath } = require('../testUtils.js');
const { table } = require('#src/resources/databases');
const Resources = require('#src/resources/Resources');
const { persistOriginClosedFloor } = require('#src/resources/auditStore');
const { certifyOriginFloor, publishOriginFloor } = require('#src/resources/originClosedFloor');
const { getIdOfRemoteNode } = require('#src/resources/nodeIdMapping');
const { setOriginCaptureIntervalForTests } = require('#src/resources/transactionBroadcast');
const { transaction } = require('#src/resources/transaction');
const { getSession } = require('#src/server/DurableSubscriptionsSession');
const { setMainIsWorker } = require('#src/server/threads/manageThreads');
const { waitFor } = require('../waitFor.js');
require('#src/server/serverHelpers/serverUtilities');

const list = (name, fallback) => (process.env[name] ?? fallback).split(',').map(Number);
const SESSION_COUNTS = list('MQTT_RESUME_BENCH_SESSIONS', '100,1000');
const WINDOWS = list('MQTT_RESUME_BENCH_WINDOW', '300,2000');
const BACKLOG = Number(process.env.MQTT_RESUME_BENCH_BACKLOG ?? 50);
const OTHER = Number(process.env.MQTT_RESUME_BENCH_OTHER ?? 20_000);
const AFTER = Number(process.env.MQTT_RESUME_BENCH_AFTER ?? 0);
const AFTER_PEER = process.env.MQTT_RESUME_BENCH_AFTER_PEER === '1';
const CHECKPOINT = process.env.MQTT_RESUME_BENCH_CHECKPOINT !== '0';
const ENTRIES = Number(process.env.MQTT_RESUME_BENCH_ENTRIES ?? 200_000);
const SEQ = Symbol.for('seq');
const user = { username: 'mqtt-resume-bench', role: { permission: { super_user: true } } };

let sequence = 0;

function certify(T) {
	const rootStore = T.primaryStore.rootStore;
	if (typeof rootStore.syncWal !== 'function') rootStore.syncWal = () => Promise.resolve();
	let floor = certifyOriginFloor(rootStore);
	for (let retry = 0; floor === null && retry < 100; retry++) floor = certifyOriginFloor(rootStore);
	if (floor) {
		persistOriginClosedFloor(T.auditStore, floor);
		publishOriginFloor(rootStore, floor);
	}
}

function applyFromOrigin(T, nodeId, logKey, id) {
	const context = { source: {}, sourceApply: true, timestamp: logKey };
	return transaction(context, async () => {
		const resource = await T.getResource(id, context);
		resource._writePublish(id, { value: id }, { isNotification: true, nodeId, version: logKey });
	});
}

async function connect(clientId, counter) {
	const session = await getSession({ clientId, user, clean: false });
	session.setListener((_topic, _message, messageId) => {
		counter.delivered++;
		counter.lastAt = performance.now();
		// answered within the turn, as a prompt client would
		queueMicrotask(() => session.acknowledge(messageId));
		return true;
	});
	session.closeConnection = () => counter.closed++;
	return session;
}

async function run(sessionCount, window) {
	const name = `ResumeBench${++sequence}`;
	const database = `resume_bench_${name}`;
	const attributes = [{ name: 'id', isPrimaryKey: true }, { name: 'value' }];
	const T = table({ table: name, database, audit: true, attributes });
	const Other = table({ table: `${name}Other`, database, audit: true, attributes });
	Resources.resources.set(name, T, { mqtt: true });
	const topic = `${name}/#`;
	await T.put('seed', { value: 0 });
	const counter = { delivered: 0, closed: 0 };
	const clientIds = Array.from({ length: sessionCount }, (_, index) => `${name}-${index}`);
	let sessions = [];
	for (const clientId of clientIds) {
		const session = await connect(clientId, counter);
		await session.addSubscription({ topic, qos: 1, rh: 2 }, true);
		sessions.push(session);
	}
	await sleep(5);
	const originFloor = Date.now();
	const originName = `peer-${name}`;
	const origin = getIdOfRemoteNode(originName, T.auditStore);
	if (CHECKPOINT) {
		T.dbisDB.putSync([SEQ, origin], {
			seqId: 1,
			nodes: [
				{
					id: origin,
					closedFloor: originFloor,
					originGeneration: 'peer-generation',
					fullCoverage: true,
					certifiedFrom: 0,
				},
			],
		});
	}
	const checkpointed = async () => {
		await sleep(2);
		certify(T);
		await waitFor(() => {
			for (const session of sessions) session.checkpoint();
			return !CHECKPOINT || sessions.every((session) => session.topics.get(topic).entry.checkpoint !== undefined);
		}, 30_000);
	};
	await checkpointed();
	// every key the other origin writes in this run is within a millisecond-scale span above its floor
	let key = originFloor;
	const nextKey = () => (key += 0.001);
	for (let index = 0; index < window; index++) await applyFromOrigin(T, origin, nextKey(), `taken-${index}`);
	for (let index = 0; index < OTHER; index++) await applyFromOrigin(Other, origin, nextKey(), `other-${index}`);
	const lateKeys = Array.from({ length: BACKLOG }, nextKey);
	await waitFor(() => counter.delivered === sessionCount * window, 300_000);
	while (Date.now() <= key + 5) await sleep(5);
	await T.put('local', { value: 'local' });
	await waitFor(() => counter.delivered === sessionCount * (window + 1), 60_000);
	await checkpointed();
	for (const session of sessions) session.disconnect(true);
	await Promise.all(sessions.map((session) => session.writes));
	for (let index = 0; index < BACKLOG; index++) await applyFromOrigin(T, origin, lateKeys[index], `late-${index}`);
	for (let index = 0; index < AFTER; index++) {
		if (AFTER_PEER) await applyFromOrigin(Other, origin, Date.now() + index * 0.001, `after-${index}`);
		else await Other.put(`after-${index}`, { value: index });
	}

	counter.delivered = 0;
	counter.lastAt = 0;
	const cpuBefore = process.cpuUsage();
	const startedAt = performance.now();
	let maxTurn = 0;
	let lastTurn = startedAt;
	const turns = setInterval(() => {
		const now = performance.now();
		if (now - lastTurn > maxTurn) maxTurn = now - lastTurn;
		lastTurn = now;
	}, 1);
	sessions = await Promise.all(clientIds.map((clientId) => connect(clientId, counter)));
	await Promise.all(sessions.map((session) => session.resume()));
	const verified = await Promise.all(sessions.map((session) => session.topics.get(topic).subscription.resumeVerified));
	const replayed = performance.now() - startedAt;
	// until what the replays queued has been sent
	let delivered;
	do {
		delivered = counter.delivered;
		await sleep(250);
	} while (delivered !== counter.delivered);
	clearInterval(turns);
	const elapsed = Math.max(replayed, counter.lastAt - startedAt);
	const cpu = process.cpuUsage(cpuBefore);
	const result = {
		'sessions': sessionCount,
		window,
		'backlog': BACKLOG,
		'other': OTHER,
		'after': AFTER_PEER ? `${AFTER} (peer)` : AFTER,
		'checkpoint': CHECKPOINT,
		'replayed ms': Math.round(replayed),
		'delivered ms': Math.round(elapsed),
		'cpu ms': Math.round((cpu.user + cpu.system) / 1000),
		'replay ms/session': +(replayed / sessionCount).toFixed(2),
		'longest turn ms': Math.round(maxTurn),
		'delivered/session': +(counter.delivered / sessionCount).toFixed(1),
		'verified': verified.every(Boolean),
		'closed': counter.closed,
	};
	for (const session of sessions) session.disconnect(true);
	await Promise.all(sessions.map((session) => session.writes));
	Resources.resources.delete?.(name);
	return result;
}

describe('MQTT durable resume from a position in each transaction log (benchmark)', function () {
	this.timeout(0);
	before(() => {
		setupTestDBPath();
		setMainIsWorker(true);
		if (!Resources.resources) Resources.resetResources();
		setOriginCaptureIntervalForTests(100);
	});
	it('measures reconnecting every session at once', async () => {
		const results = [];
		for (const sessionCount of SESSION_COUNTS) {
			for (const window of WINDOWS) results.push(await run(sessionCount, window));
		}
		console.table(results);
	});
	it('measures reading a log range with and without its positions tracked', async function () {
		const name = `RangeBench${++sequence}`;
		const T = table({
			table: name,
			database: `resume_bench_${name}`,
			audit: true,
			attributes: [{ name: 'id', isPrimaryKey: true }, { name: 'value' }],
		});
		if (typeof T.auditStore.getRange({ start: 1 }).logPositions !== 'function') this.skip();
		for (let index = 0; index < ENTRIES; index++) await T.put(`r${index % 1000}`, { value: index });
		const read = (trackPositions) => {
			// from the log's first entry with no key bound, as the broadcast reads: only such a read has positions
			const range = T.auditStore.getRange({ start: 0, trackPositions });
			const startedAt = performance.now();
			let count = 0;
			let checksum = 0;
			for (const entry of range) {
				count++;
				// what the broadcast reads per entry while a subscription keeps positions
				if (trackPositions) checksum += range.lastPositionBefore().offset + range.lastLogName().length;
				else checksum += entry.txnLogKey;
			}
			return { count, ms: performance.now() - startedAt, checksum };
		};
		const results = [];
		for (let round = 0; round < 5; round++) {
			const untracked = read(false);
			const tracked = read(true);
			results.push({
				'entries': untracked.count,
				'untracked ns/entry': Math.round((untracked.ms * 1e6) / untracked.count),
				'tracked ns/entry': Math.round((tracked.ms * 1e6) / tracked.count),
			});
		}
		console.table(results);
		// what the first subscription that keeps positions pays per log: the transaction before where the broadcast
		// stands is found by reading that log's file from its start, and after that from the last place known
		const firstRead = () => {
			const range = T.auditStore.getRange({ peekAhead: true });
			range[Symbol.iterator]().next();
			range.trackPositions(true);
			const startedAt = performance.now();
			const position = range.logPositions().get('local');
			return { ms: performance.now() - startedAt, position };
		};
		const lookups = [];
		for (let round = 0; round < 3; round++) {
			T.auditStore.knownPositions.clear();
			const cold = firstRead();
			const warm = firstRead();
			lookups.push({
				'file offset': cold.position.offset,
				'first read ms': Number(cold.ms.toFixed(2)),
				'next range µs': Math.round(warm.ms * 1000),
			});
		}
		console.table(lookups);
	});
});
