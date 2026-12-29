require('../testUtils');
const assert = require('node:assert');
const { setupTestDBPath } = require('../testUtils');
const { waitFor } = require('../waitFor.js');
const { table } = require('#src/resources/databases');
const { setMainIsWorker } = require('#src/server/threads/manageThreads');
const { transaction } = require('#src/resources/transaction');
const { getIdOfRemoteNode, getThisNodeId } = require('#src/resources/nodeIdMapping');
const { setAbortMarkersForTests } = require('#src/resources/transactionLogAbortMarkers');
const {
	establishAbortMarkedHistory,
	endsAfter,
	forgetAbortMarkedHistoryForTests,
	abortMarkedFrom,
} = require('#src/resources/auditStore');
const { mkdtempSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { spawnSync } = require('node:child_process');

// LMDB keys its log by local time, so an applied publish carries no origin log key to find it by.
const isLMDB = process.env.HARPER_STORAGE_ENGINE === 'lmdb';

describe('Re-delivered replicated publishes', function () {
	this.timeout(10000);
	let Topics, peer, otherPeer, subscription;
	let received = [];
	let lastLogKey = Date.now() - 3_600_000;
	const originClock = () => (lastLogKey += 10_000);
	let markers = 0;

	before(async function () {
		if (isLMDB) return this.skip();
		setupTestDBPath();
		setMainIsWorker(true);
		Topics = table({
			table: 'RedeliveredPublishes',
			database: 'redeliveredPublishes',
			attributes: [{ name: 'id', isPrimaryKey: true }, { name: 'n' }],
			audit: true,
		});
		peer = getIdOfRemoteNode('publish-peer-a', Topics.auditStore);
		otherPeer = getIdOfRemoteNode('publish-peer-b', Topics.auditStore);
		subscription = await Topics.subscribe({ isCollection: true, omitCurrent: true });
		subscription.on('data', (event) => {
			if (event.type === 'message') received.push(`${event.id}:${event.value?.n}`);
		});
	});
	after(() => subscription?.end());
	beforeEach(() => {
		received = [];
	});

	function applyFrame(logKey, publishes, nodeId = peer) {
		const context = { source: {}, sourceApply: true, timestamp: logKey };
		return transaction(context, async () => {
			for (const { id, n, version = logKey } of publishes) {
				const resource = await Topics.getResource(id, context);
				resource._writePublish(id, { n }, { isNotification: true, nodeId, version });
			}
		});
	}

	// Entries in one origin's log are delivered in log order, so once a later publish from that origin
	// arrives, anything an earlier apply logged has been delivered too.
	async function drain(nodeId = peer) {
		const marker = `marker-${++markers}`;
		await applyFrame(originClock(), [{ id: marker, n: 0 }], nodeId);
		await waitFor(() => received.includes(`${marker}:0`), { timeout: 5000, message: `${marker} not delivered` });
		received = received.filter((delivery) => !delivery.startsWith('marker-'));
	}

	function loggedMessages(id) {
		return [...Topics.auditStore.getRange({ start: 1, log: peer })].filter(
			(entry) => entry.recordId === id && entry.type === 'message'
		).length;
	}

	it('delivers a publish re-delivered at its origin key once', async () => {
		const logKey = originClock();
		await applyFrame(logKey, [{ id: 'sensor/1', n: 1 }]);
		await drain();
		assert.deepEqual(received, ['sensor/1:1']);
		for (let i = 0; i < 3; i++) await applyFrame(logKey, [{ id: 'sensor/1', n: 1 }]);
		await drain();
		assert.deepEqual(received, ['sensor/1:1']);
		assert.equal(loggedMessages('sensor/1'), 1);
	});

	it('delivers a root-topic publish re-delivered at its origin key once', async () => {
		const logKey = originClock();
		await applyFrame(logKey, [{ id: null, n: 1 }]);
		await drain();
		await applyFrame(logKey, [{ id: null, n: 1 }]);
		await drain();
		assert.deepEqual(received, ['null:1']);
		assert.equal(loggedMessages(null), 1);
	});

	it('delivers a re-streamed run once, after newer publishes already arrived', async () => {
		const keys = [originClock(), originClock(), originClock()];
		for (const [i, logKey] of keys.entries()) await applyFrame(logKey, [{ id: 'sensor/run', n: i }]);
		const newer = originClock();
		await applyFrame(newer, [{ id: 'sensor/run', n: 3 }]);
		for (const [i, logKey] of [...keys, newer].entries()) await applyFrame(logKey, [{ id: 'sensor/run', n: i }]);
		await drain();
		assert.deepEqual(received, ['sensor/run:0', 'sensor/run:1', 'sensor/run:2', 'sensor/run:3']);
	});

	it('delivers every publish of a re-delivered transaction once, including two to one topic', async () => {
		const logKey = originClock();
		const frame = [
			{ id: 'sensor/2', n: 1 },
			{ id: 'sensor/2', n: 2 },
			{ id: 'sensor/3', n: 1 },
		];
		await applyFrame(logKey, frame);
		await applyFrame(logKey, frame);
		await drain();
		assert.deepEqual(received.sort(), ['sensor/2:1', 'sensor/2:2', 'sensor/3:1']);
	});

	it('delivers a publish to a multi-segment id re-delivered at its origin key once', async () => {
		const logKey = originClock();
		await applyFrame(logKey, [{ id: ['sensor', 'a', 'b'], n: 1 }]);
		await applyFrame(logKey, [{ id: ['sensor', 'a', 'b'], n: 1 }]);
		await drain();
		assert.deepEqual(received, ['sensor,a,b:1']);
	});

	it('delivers a publish once when its transaction also wrote the record it lands on', async () => {
		const logKey = originClock();
		const frame = () => {
			const context = { source: {}, sourceApply: true, timestamp: logKey };
			return transaction(context, async () => {
				const resource = await Topics.getResource('sensor/8', context);
				await resource._writeUpdate('sensor/8', { id: 'sensor/8', n: 'state' }, true, {
					isNotification: true,
					nodeId: peer,
					version: logKey,
				});
				resource._writePublish('sensor/8', { n: 1 }, { isNotification: true, nodeId: peer, version: logKey });
			});
		};
		await frame();
		await frame();
		await drain();
		assert.deepEqual(received, ['sensor/8:1']);
		assert.equal((await Topics.get('sensor/8')).n, 'state');
	});

	it('delivers a late publish that is new to this node, below keys it already applied', async () => {
		const late = originClock();
		await applyFrame(originClock(), [{ id: 'sensor/4', n: 2 }]);
		await applyFrame(late, [{ id: 'sensor/4', n: 1 }]);
		await drain();
		assert.deepEqual(received, ['sensor/4:2', 'sensor/4:1']);
	});

	it('delivers a newer publish once when a late publish to its topic applied after it', async () => {
		const late = originClock();
		const newer = originClock();
		await applyFrame(newer, [{ id: 'sensor/9', n: 2 }]);
		await applyFrame(late, [{ id: 'sensor/9', n: 1 }]);
		await applyFrame(newer, [{ id: 'sensor/9', n: 2 }]);
		await applyFrame(late, [{ id: 'sensor/9', n: 1 }]);
		await drain();
		assert.deepEqual(received, ['sensor/9:2', 'sensor/9:1']);
	});

	it('delivers a publish whose version differs from its log key once', async () => {
		const logKey = originClock();
		await applyFrame(logKey, [{ id: 'sensor/10', n: 1, version: logKey - 5_000 }]);
		await applyFrame(logKey, [{ id: 'sensor/10', n: 1, version: logKey - 5_000 }]);
		await drain();
		assert.deepEqual(received, ['sensor/10:1']);
	});

	it('reads the log once per delivery of a wide transaction', async () => {
		const logKey = originClock();
		const frame = Array.from({ length: 2000 }, (_, n) => ({ id: `wide/${n}`, n }));
		const log = Topics.auditStore.logById(peer);
		const originalQuery = log.query;
		const originalRange = Topics.auditStore.getRange;
		const reads = { probes: 0, ranges: 0 };
		// rocksdb-js defines query as non-writable
		Object.defineProperty(log, 'query', {
			configurable: true,
			value(options, ...args) {
				if (options?.start === logKey) reads.probes++;
				return originalQuery.call(this, options, ...args);
			},
		});
		Topics.auditStore.getRange = function (options, ...args) {
			if (options?.start === logKey) reads.ranges++;
			return originalRange.call(this, options, ...args);
		};
		const counted = async () => {
			reads.probes = reads.ranges = 0;
			await applyFrame(logKey, frame);
			return { ...reads };
		};
		try {
			assert.deepEqual(await counted(), { probes: 0, ranges: 0 }, 'a first delivery to new topics');
			// one decoded range read, which queries the log once, for the whole re-delivered transaction
			assert.deepEqual(await counted(), { probes: 1, ranges: 1 }, 'a re-delivery');
		} finally {
			delete log.query;
			Topics.auditStore.getRange = originalRange;
			await drain();
		}
		assert.equal(received.length, 2000);
		assert.equal(new Set(received).size, 2000);
	});

	it('reads no log for an in-order publish to topics it holds', async () => {
		const frame = Array.from({ length: 50 }, (_, n) => ({ id: `held/${n}`, n: 1 }));
		await applyFrame(originClock(), frame);
		const log = Topics.auditStore.logById(peer);
		const originalQuery = log.query;
		let probes = 0;
		Object.defineProperty(log, 'query', {
			configurable: true,
			value(...args) {
				probes++;
				return originalQuery.apply(this, args);
			},
		});
		try {
			await applyFrame(
				originClock(),
				frame.map(({ id }) => ({ id, n: 2 }))
			);
		} finally {
			delete log.query;
			await drain();
		}
		assert.equal(probes, 0);
		assert.equal(received.filter((delivery) => delivery.endsWith(':2')).length, 50);
	});

	it('reads no log for the first publish to a new topic', async () => {
		await applyFrame(originClock(), [{ id: 'warm/0', n: 0 }]);
		const log = Topics.auditStore.logById(peer);
		const originalQuery = log.query;
		let probes = 0;
		Object.defineProperty(log, 'query', {
			configurable: true,
			value(...args) {
				probes++;
				return originalQuery.apply(this, args);
			},
		});
		try {
			await applyFrame(originClock(), [{ id: 'fresh/1', n: 1 }]);
		} finally {
			delete log.query;
			await drain();
		}
		assert.equal(probes, 0);
		assert.ok(received.includes('fresh/1:1'));
	});

	it('delivers publishes from two origins at the same key and topic', async () => {
		const logKey = originClock();
		await applyFrame(logKey, [{ id: 'sensor/5', n: 1 }]);
		await applyFrame(logKey, [{ id: 'sensor/5', n: 2 }], otherPeer);
		await drain();
		await drain(otherPeer);
		assert.deepEqual(received.sort(), ['sensor/5:1', 'sensor/5:2']);
	});

	it('delivers a publish at a known key under a different version', async () => {
		const logKey = originClock();
		await applyFrame(logKey, [{ id: 'sensor/6', n: 1, version: logKey }]);
		await applyFrame(logKey, [{ id: 'sensor/6', n: 2, version: logKey - 1 }]);
		await drain();
		assert.deepEqual(received, ['sensor/6:1', 'sensor/6:2']);
	});

	it('leaves the record a keyed publish lands on unchanged when it is re-delivered', async () => {
		const putKey = originClock();
		const context = { source: {}, sourceApply: true, timestamp: putKey };
		await transaction(context, async () => {
			const resource = await Topics.getResource('sensor/7', context);
			await resource._writeUpdate('sensor/7', { id: 'sensor/7', n: 'retained' }, true, {
				isNotification: true,
				nodeId: peer,
				version: putKey,
			});
		});
		const logKey = originClock();
		await applyFrame(logKey, [{ id: 'sensor/7', n: 1 }]);
		await applyFrame(logKey, [{ id: 'sensor/7', n: 1 }]);
		await drain();
		assert.deepEqual(
			received.filter((delivery) => delivery !== 'sensor/7:retained'),
			['sensor/7:1']
		);
		assert.equal((await Topics.get('sensor/7')).n, 'retained');
	});

	it('in a log an earlier process wrote, skips a re-delivered publish its record holds, even after a late one', async () => {
		const logName = Topics.auditStore.logById(peer).name;
		const prior = Topics.auditStore.abortMarkedHistory;
		Topics.auditStore.abortMarkedHistory = {
			baseline: new Map([[logName, Number.MAX_SAFE_INTEGER]]),
			recheckAt: new Map([[logName, Infinity]]),
		};
		try {
			const late = originClock();
			const newer = originClock();
			await applyFrame(newer, [{ id: 'sensor/12', n: 2 }]);
			await applyFrame(newer, [{ id: 'sensor/12', n: 2 }]);
			await applyFrame(late, [{ id: 'sensor/12', n: 1 }]);
			await applyFrame(newer, [{ id: 'sensor/12', n: 2 }]);
			await drain();
			assert.deepEqual(received, ['sensor/12:2', 'sensor/12:1']);
		} finally {
			Topics.auditStore.abortMarkedHistory = prior;
		}
	});

	describe('to a table that expires records, after a restart', function () {
		let Expiring, expiringSubscription, priorHistory;
		let deliveries = [];

		before(async function () {
			if (isLMDB) return this.skip();
			Expiring = table({
				table: 'RedeliveredPublishesExpiring',
				database: 'redeliveredPublishes',
				attributes: [{ name: 'id', isPrimaryKey: true }, { name: 'n' }],
				audit: true,
			});
			Expiring.setTTLExpiration({ expiration: 3600 });
			await applyFrame(originClock(), [{ id: 'expiring-warm', n: 0 }]);
			expiringSubscription = await Expiring.subscribe({ isCollection: true, omitCurrent: true });
			expiringSubscription.on('data', (event) => {
				if (event.type === 'message') deliveries.push(`${event.id}:${event.value?.n}`);
			});
		});
		after(() => expiringSubscription?.end());
		beforeEach(() => {
			deliveries = [];
			priorHistory = Topics.auditStore.abortMarkedHistory;
		});
		afterEach(() => {
			Topics.auditStore.abortMarkedHistory = priorHistory;
		});

		function apply(logKey, publishes, nodeId = peer) {
			const context = { source: {}, sourceApply: true, timestamp: logKey };
			return transaction(context, async () => {
				for (const { id, n } of publishes) {
					const resource = await Expiring.getResource(id, context);
					resource._writePublish(id, { n }, { isNotification: true, nodeId, version: logKey });
				}
			});
		}

		async function drainExpiring(nodeId = peer) {
			const marker = `marker-${++markers}`;
			await apply(originClock(), [{ id: marker, n: 0 }], nodeId);
			await waitFor(() => deliveries.includes(`${marker}:0`), { timeout: 5000, message: `${marker} not delivered` });
			deliveries = deliveries.filter((delivery) => !delivery.startsWith('marker-'));
		}

		// evict() keeps an audited record with no value, which a publish leaves; removing it leaves the log as an eviction does
		async function evict(id) {
			assert.ok(Expiring.primaryStore.getEntry(id), `${id} has a record to evict`);
			await Expiring.primaryStore.remove(id);
			assert.equal(Expiring.primaryStore.getEntry(id), undefined, `${id} was evicted`);
		}

		// recheckAt keeps the earlier process's entries untrusted: these tests never purge them
		function restartedAt({ sequence, offset }) {
			const name = Topics.auditStore.logById(peer).name;
			Topics.auditStore.abortMarkedHistory = {
				baseline: new Map([[name, sequence]]),
				from: new Map([[name, { sequence, offset: offset ?? Infinity }]]),
				recheckAt: new Map([[name, Infinity]]),
			};
		}
		const writeHead = () => Topics.auditStore.logById(peer).getStats().nextLogPosition;

		it('skips a re-delivered publish whose record was evicted, by its entry written since the restart', async () => {
			forgetAbortMarkedHistoryForTests(Topics.auditStore);
			establishAbortMarkedHistory(Topics.auditStore);
			const logKey = originClock();
			await apply(logKey, [{ id: 'expiring/1', n: 1 }]);
			await evict('expiring/1');
			await apply(logKey, [{ id: 'expiring/1', n: 1 }]);
			await drainExpiring();
			assert.deepEqual(deliveries, ['expiring/1:1']);
		});

		it('skips a re-delivered publish on a table whose records carry @expiresAt and no TTL', async () => {
			const WithExpiresAt = table({
				table: 'RedeliveredPublishesExpiresAt',
				database: 'redeliveredPublishes',
				attributes: [{ name: 'id', isPrimaryKey: true }, { name: 'n' }, { name: 'expiresAt', expiresAt: true }],
				audit: true,
			});
			const seen = [];
			const sub = await WithExpiresAt.subscribe({ isCollection: true, omitCurrent: true });
			sub.on('data', (event) => {
				if (event.type === 'message') seen.push(`${event.id}:${event.value?.n}`);
			});
			const publish = (logKey) => {
				const context = { source: {}, sourceApply: true, timestamp: logKey };
				return transaction(context, async () => {
					const resource = await WithExpiresAt.getResource('expires/1', context);
					resource._writePublish('expires/1', { n: 1 }, { isNotification: true, nodeId: peer, version: logKey });
				});
			};
			try {
				restartedAt(writeHead());
				const logKey = originClock();
				await publish(logKey);
				await WithExpiresAt.primaryStore.remove('expires/1');
				await publish(logKey);
				const marker = originClock();
				const context = { source: {}, sourceApply: true, timestamp: marker };
				await transaction(context, async () => {
					const resource = await WithExpiresAt.getResource('marker', context);
					resource._writePublish('marker', { n: 0 }, { isNotification: true, nodeId: peer, version: marker });
				});
				await waitFor(() => seen.includes('marker:0'), { timeout: 5000, message: 'marker not delivered' });
				assert.deepEqual(seen, ['expires/1:1', 'marker:0']);
			} finally {
				sub.end();
			}
		});

		it('skips one whose entry is in a file after the one open, without an offset recorded', async () => {
			restartedAt({ sequence: writeHead().sequence - 1 });
			const logKey = originClock();
			await apply(logKey, [{ id: 'expiring/2', n: 1 }]);
			await evict('expiring/2');
			await apply(logKey, [{ id: 'expiring/2', n: 1 }]);
			await drainExpiring();
			assert.deepEqual(deliveries, ['expiring/2:1']);
		});

		it('delivers a publish again when its only entry was written before the restart', async () => {
			const logKey = originClock();
			await apply(logKey, [{ id: 'expiring/3', n: 1 }]);
			await evict('expiring/3');
			forgetAbortMarkedHistoryForTests(Topics.auditStore);
			establishAbortMarkedHistory(Topics.auditStore);
			await apply(logKey, [{ id: 'expiring/3', n: 1 }]);
			await drainExpiring();
			assert.deepEqual(deliveries, ['expiring/3:1', 'expiring/3:1']);
		});

		it('lets a held topic skip while an evicted one in the same transaction is delivered again', async () => {
			const logKey = originClock();
			const frame = [
				{ id: 'expiring/held', n: 1 },
				{ id: 'expiring/4', n: 1 },
			];
			await apply(logKey, frame);
			await evict('expiring/4');
			restartedAt(writeHead());
			await apply(logKey, frame);
			await drainExpiring();
			assert.deepEqual(deliveries, ['expiring/held:1', 'expiring/4:1', 'expiring/4:1']);
		});

		it('skips an evicted topic written since the restart after a held one, reading the log once', async () => {
			restartedAt(writeHead());
			const logKey = originClock();
			const frame = [
				{ id: 'expiring/held2', n: 1 },
				{ id: 'expiring/7', n: 1 },
			];
			await apply(logKey, frame);
			await evict('expiring/7');
			const read = [];
			const getRange = Topics.auditStore.getRange;
			Topics.auditStore.getRange = function (options) {
				if (options?.exactStart) read.push(options.includeLogPosition);
				return getRange.call(this, options);
			};
			try {
				await apply(logKey, frame);
			} finally {
				Topics.auditStore.getRange = getRange;
			}
			await drainExpiring();
			assert.deepEqual(read, [true]);
			assert.deepEqual(deliveries, ['expiring/held2:1', 'expiring/7:1']);
		});

		it('reads the log once for a transaction spanning a held topic on another table and an evicted one', async () => {
			restartedAt(writeHead());
			const logKey = originClock();
			const frame = () => {
				const context = { source: {}, sourceApply: true, timestamp: logKey };
				return transaction(context, async () => {
					const held = await Topics.getResource('spanning/held', context);
					held._writePublish('spanning/held', { n: 1 }, { isNotification: true, nodeId: peer, version: logKey });
					const evicted = await Expiring.getResource('expiring/8', context);
					evicted._writePublish('expiring/8', { n: 1 }, { isNotification: true, nodeId: peer, version: logKey });
				});
			};
			await frame();
			await evict('expiring/8');
			const read = [];
			const getRange = Topics.auditStore.getRange;
			Topics.auditStore.getRange = function (options) {
				if (options?.exactStart) read.push(options.includeLogPosition);
				return getRange.call(this, options);
			};
			try {
				await frame();
			} finally {
				Topics.auditStore.getRange = getRange;
			}
			await drainExpiring();
			await drain();
			assert.deepEqual(read, [true]);
			assert.deepEqual(deliveries, ['expiring/8:1']);
			assert.deepEqual(received, ['spanning/held:1']);
		});

		it('reads no log for a new transaction spanning a held table and one that drops records', async () => {
			restartedAt(writeHead());
			const logKey = originClock();
			const log = Topics.auditStore.logById(peer);
			const originalQuery = log.query;
			let probes = 0;
			Object.defineProperty(log, 'query', {
				configurable: true,
				value(...args) {
					probes++;
					return originalQuery.apply(this, args);
				},
			});
			try {
				const context = { source: {}, sourceApply: true, timestamp: logKey };
				await transaction(context, async () => {
					const held = await Topics.getResource('spanning/fresh', context);
					held._writePublish('spanning/fresh', { n: 1 }, { isNotification: true, nodeId: peer, version: logKey });
					const evicting = await Expiring.getResource('expiring/12', context);
					evicting._writePublish('expiring/12', { n: 1 }, { isNotification: true, nodeId: peer, version: logKey });
				});
			} finally {
				delete log.query;
			}
			await drainExpiring();
			await drain();
			assert.equal(probes, 0);
			assert.deepEqual(deliveries, ['expiring/12:1']);
			assert.deepEqual(received, ['spanning/fresh:1']);
		});

		it('reads positions only from a log holding pre-restart entries', async () => {
			const logKey = originClock();
			await apply(logKey, [{ id: 'expiring/6', n: 1 }]);
			const read = [];
			const getRange = Topics.auditStore.getRange;
			Topics.auditStore.getRange = function (options) {
				if (options?.exactStart) read.push(options.includeLogPosition);
				return getRange.call(this, options);
			};
			try {
				Topics.auditStore.abortMarkedHistory = {
					baseline: new Map([['local', 1]]),
					from: new Map([['local', { sequence: 1, offset: Infinity }]]),
					recheckAt: new Map([['local', Infinity]]),
				};
				await apply(logKey, [{ id: 'expiring/6', n: 1 }]);
				restartedAt(writeHead());
				await apply(logKey, [{ id: 'expiring/6', n: 1 }]);
				await evict('expiring/6');
				await apply(logKey, [{ id: 'expiring/6', n: 1 }]);
				await evict('expiring/6');
				restartedAt({ sequence: 0 });
				Topics.auditStore.abortMarkedHistory.recheckAt.clear();
				await apply(logKey, [{ id: 'expiring/6', n: 1 }]);
			} finally {
				Topics.auditStore.getRange = getRange;
			}
			await drainExpiring();
			assert.equal(Topics.auditStore.abortMarkedHistory.baseline.size, 0);
			assert.deepEqual(read, [false, true, true, false]);
			assert.deepEqual(deliveries, ['expiring/6:1', 'expiring/6:1']);
		});

		it('skips a re-sent publish logged before its table started dropping records', async () => {
			restartedAt(writeHead());
			const Later = table({
				table: 'RedeliveredPublishesLaterExpiring',
				database: 'redeliveredPublishes',
				attributes: [{ name: 'id', isPrimaryKey: true }, { name: 'n' }],
				audit: true,
			});
			const received = [];
			const subscription = await Later.subscribe({ isCollection: true, omitCurrent: true });
			subscription.on('data', (event) => {
				if (event.type === 'message') received.push(`${event.id}:${event.value?.n}`);
			});
			const applyLater = (logKey, id = 'later/1') => {
				const context = { source: {}, sourceApply: true, timestamp: logKey };
				return transaction(context, async () => {
					const resource = await Later.getResource(id, context);
					resource._writePublish(id, { n: 1 }, { isNotification: true, nodeId: peer, version: logKey });
				});
			};
			try {
				const logKey = originClock();
				await applyLater(logKey);
				Later.setTTLExpiration({ expiration: 3600 });
				await Later.primaryStore.remove('later/1');
				await applyLater(logKey);
				await applyLater(originClock(), 'later-marker');
				await waitFor(() => received.includes('later-marker:1'), {
					timeout: 5000,
					message: 'later-marker not delivered',
				});
				assert.deepEqual(received, ['later/1:1', 'later-marker:1']);
			} finally {
				subscription.end();
			}
		});

		it('settles and raises the applied-key maximum with one atomic read per origin transaction', async () => {
			const words = [];
			const counted = (name) => {
				const original = Atomics[name];
				Atomics[name] = function (array, ...rest) {
					if (array instanceof BigUint64Array) words.push(name);
					return original.call(this, array, ...rest);
				};
				return () => (Atomics[name] = original);
			};
			const restores = [counted('load'), counted('compareExchange')];
			try {
				await apply(
					originClock(),
					Array.from({ length: 20 }, (_, n) => ({ id: `expiring/atomic/${n}`, n: 1 }))
				);
				await apply(
					originClock(),
					Array.from({ length: 20 }, (_, n) => ({ id: `expiring/atomic/${n}`, n: 2 }))
				);
			} finally {
				for (const restore of restores) restore();
			}
			assert.deepEqual(words, ['load', 'compareExchange', 'load', 'compareExchange']);
		});

		it("keeps no applied-key maximum for this node's own id", async () => {
			const own = getThisNodeId(Topics.auditStore);
			Topics.auditStore.appliedKeyWords?.delete(own);
			await apply(originClock(), [{ id: 'expiring/own/1', n: 1 }], own);
			assert.equal(Topics.auditStore.appliedKeyWords?.has(own) ?? false, false);
		});

		it('reads no log for publishes above every key this process applied, and once for a late transaction', async () => {
			restartedAt(writeHead());
			const lateKey = originClock();
			const log = Topics.auditStore.logById(peer);
			const originalQuery = log.query;
			const probes = [];
			Object.defineProperty(log, 'query', {
				configurable: true,
				value(...args) {
					probes.push(args[0]?.start);
					return originalQuery.apply(this, args);
				},
			});
			try {
				const forward = originClock();
				await apply(
					forward,
					Array.from({ length: 20 }, (_, n) => ({ id: `expiring/wide/${n}`, n: 1 }))
				);
				await apply(originClock(), [{ id: 'expiring/wide/0', n: 2 }]);
				await apply(
					lateKey,
					Array.from({ length: 20 }, (_, n) => ({ id: `expiring/late/${n}`, n: 1 }))
				);
			} finally {
				delete log.query;
			}
			await drainExpiring();
			assert.deepEqual(probes, [lateKey]);
			assert.equal(deliveries.length, 41);
		});

		it('skips a re-sent publish after a replayed earlier put recreated its evicted record', async () => {
			restartedAt(writeHead());
			const putKey = originClock();
			const publishKey = originClock();
			const put = () => {
				const context = { source: {}, sourceApply: true, timestamp: putKey };
				return transaction(context, async () => {
					const resource = await Expiring.getResource('expiring/9', context);
					await resource._writeUpdate('expiring/9', { id: 'expiring/9', n: 1 }, true, {
						isNotification: true,
						nodeId: peer,
						version: putKey,
					});
				});
			};
			await put();
			await apply(publishKey, [{ id: 'expiring/9', n: 2 }]);
			await evict('expiring/9');
			await put();
			assert.equal(Expiring.primaryStore.getEntry('expiring/9')?.version, putKey, 'the replayed put recreated it');
			await apply(publishKey, [{ id: 'expiring/9', n: 2 }]);
			await drainExpiring();
			assert.deepEqual(deliveries, ['expiring/9:2']);
		});

		it('lets a thread that opens the log later trust what an earlier thread wrote since the restart', async () => {
			forgetAbortMarkedHistoryForTests(Topics.auditStore);
			establishAbortMarkedHistory(Topics.auditStore);
			const logKey = originClock();
			await apply(logKey, [{ id: 'expiring/10', n: 1 }]);
			await evict('expiring/10');
			establishAbortMarkedHistory(Topics.auditStore);
			await apply(logKey, [{ id: 'expiring/10', n: 1 }]);
			await drainExpiring();
			assert.deepEqual(deliveries, ['expiring/10:1']);
		});

		it('lets a thread that opens a log this process created trust all of it', async () => {
			forgetAbortMarkedHistoryForTests(Topics.auditStore);
			establishAbortMarkedHistory(Topics.auditStore);
			const created = getIdOfRemoteNode('publish-peer-created', Topics.auditStore);
			const logKey = originClock();
			await apply(logKey, [{ id: 'expiring/11', n: 1 }], created);
			await evict('expiring/11');
			establishAbortMarkedHistory(Topics.auditStore);
			await apply(logKey, [{ id: 'expiring/11', n: 1 }], created);
			await drainExpiring(created);
			assert.deepEqual(deliveries, ['expiring/11:1']);
		});

		it('distrusts what an earlier thread wrote when the database has no generation', async () => {
			const generation = Topics.auditStore.databaseGeneration;
			try {
				Topics.auditStore.databaseGeneration = undefined;
				establishAbortMarkedHistory(Topics.auditStore);
				const logKey = originClock();
				await apply(logKey, [{ id: 'expiring/12', n: 1 }]);
				await evict('expiring/12');
				establishAbortMarkedHistory(Topics.auditStore);
				await apply(logKey, [{ id: 'expiring/12', n: 1 }]);
				await drainExpiring();
				assert.deepEqual(deliveries, ['expiring/12:1', 'expiring/12:1']);
			} finally {
				Topics.auditStore.databaseGeneration = generation;
			}
		});

		it('gives each entry read from one log the position at its own end', async () => {
			const logKey = originClock();
			await apply(logKey, [
				{ id: 'expiring/position/1', n: 1 },
				{ id: 'expiring/position/2', n: 1 },
			]);
			await apply(originClock(), [{ id: 'expiring/position/3', n: 1 }]);
			const raw = Topics.auditStore.logById(peer).query({ start: logKey });
			const ends = [];
			for (const _entry of raw) ends.push(raw.position);
			for (const exactStart of [false, true]) {
				const read = [
					...Topics.auditStore.getRange({ start: logKey, exactStart, log: peer, includeLogPosition: true }),
				].map((entry) => entry.logPosition);
				assert.ok(read.length >= 3);
				assert.deepEqual(read, ends.slice(0, read.length));
			}
		});

		it('reads no log for an evicted topic while which entries to trust is unknown', async () => {
			const logKey = originClock();
			await apply(logKey, [{ id: 'expiring/5', n: 1 }]);
			await evict('expiring/5');
			Topics.auditStore.abortMarkedHistory = undefined;
			const log = Topics.auditStore.logById(peer);
			const originalQuery = log.query;
			let probes = 0;
			Object.defineProperty(log, 'query', {
				configurable: true,
				value(...args) {
					probes++;
					return originalQuery.apply(this, args);
				},
			});
			try {
				await apply(logKey, [{ id: 'expiring/5', n: 1 }]);
			} finally {
				delete log.query;
			}
			await drainExpiring();
			assert.equal(probes, 0);
			assert.deepEqual(deliveries, ['expiring/5:1', 'expiring/5:1']);
		});
	});

	it('reads an entry at the end of the file it is in, and finds a reopened log at the end of its last entry', async () => {
		const { RocksDatabase } = require('../rocksdbBindings.mts').rocksdbBindings();
		const path = mkdtempSync(join(tmpdir(), 'log-positions-'));
		const write = async (db, log, n) => {
			for (let i = 0; i < n; i++)
				await db.transaction(async (txn) => {
					log.addEntry(Buffer.from('entry'.padEnd(30, '-')), txn.id);
					await db.put(`key-${i}`, 'value');
				});
		};
		const positions = (log) => {
			const iterator = log.query({ start: 0 });
			const ends = [];
			for (const _entry of iterator) ends.push(iterator.position);
			return ends;
		};
		let db;
		try {
			db = RocksDatabase.open(path, { transactionLogMaxSize: 200 });
			await write(db, db.useLog('peer'), 8);
			const ends = positions(db.useLog('peer'));
			assert.ok(db.useLog('peer').getStats().fileCount > 1, 'the log rotated');
			for (let i = 1; i < ends.length; i++) {
				if (ends[i].sequence === ends[i - 1].sequence) assert.ok(ends[i].offset > ends[i - 1].offset);
				else assert.equal(ends[i].sequence, ends[i - 1].sequence + 1);
			}
			for (let i = 0; i < ends.length - 1; i++) {
				if (ends[i + 1].sequence !== ends[i].sequence)
					assert.equal(ends[i].offset, db.useLog('peer').getLogFileSize(ends[i].sequence));
			}
			db.close();
			db = undefined;
			db = RocksDatabase.open(path, { transactionLogMaxSize: 200 });
			const log = db.useLog('peer');
			const head = log.getStats().nextLogPosition;
			assert.deepEqual(head, ends.at(-1));
			await write(db, log, 8);
			const after = positions(log);
			assert.ok(after.at(-1).sequence > head.sequence, 'the reopened log rotated');
			assert.deepEqual(after.slice(0, ends.length), ends);
			assert.ok(!endsAfter(after[ends.length - 1], head));
			assert.ok(after.slice(ends.length).every((end) => endsAfter(end, head)));
		} finally {
			db?.close();
			rmSync(path, { recursive: true, force: true });
		}
	});

	it('finds a log reopened after a killed process at or past its orphan of an aborted batch', async () => {
		const { RocksDatabase } = require('../rocksdbBindings.mts').rocksdbBindings();
		const path = mkdtempSync(join(tmpdir(), 'log-crash-'));
		const script = `
			const { RocksDatabase } = require(${JSON.stringify(require.resolve('@harperfast/rocksdb-js'))});
			(async () => {
				RocksDatabase.config({ transactionLogAbortMarkers: false });
				const db = RocksDatabase.open(${JSON.stringify(path)});
				const log = db.useLog('peer');
				for (let i = 0; i < 5; i++)
					await db.transaction(async (txn) => {
						log.addEntry(Buffer.from('entry-' + i), txn.id);
						await db.put('key-' + i, 'value');
					});
				// an at-commit conflict after the log write leaves the batch in the log, unmarked
				try {
					await db.transaction(
						async (txn) => {
							await db.get('contended', { transaction: txn });
							log.addEntry(Buffer.from('orphan'), txn.id);
							await db.put('contended', 'mine', { transaction: txn });
							await db.transaction(async () => db.put('contended', 'theirs'));
						},
						{ maxRetries: 0 }
					);
				} catch {}
				process.kill(process.pid, 'SIGKILL');
			})();`;
		const child = spawnSync(process.execPath, ['-e', script], { encoding: 'utf8', timeout: 30000 });
		assert.equal(child.signal, 'SIGKILL', child.stderr);
		let db;
		try {
			db = RocksDatabase.open(path);
			const log = db.useLog('peer');
			const head = log.getStats().nextLogPosition;
			const entries = [];
			let orphans = 0;
			for (const readUncommitted of [false, true]) {
				let count = 0;
				const iterator = log.query({ start: 0, readUncommitted });
				for (const entry of iterator) {
					count++;
					if (entry.data.toString() === 'orphan') orphans++;
					assert.ok(!endsAfter(iterator.position, head));
				}
				entries.push(count);
			}
			assert.equal(orphans, 2, 'the orphan is in the log for both readers');
			assert.equal(await db.get('contended'), 'theirs', 'the batch that logged the orphan aborted');
			assert.deepEqual(entries, [6, 6]);
		} finally {
			db?.close();
			rmSync(path, { recursive: true, force: true });
		}
	});

	it('bounds a peer with node id 0 by its own log, not the local one', () => {
		const store = {
			log: { name: 'local' },
			logById: (id) => (id === 0 ? { name: 'peer-zero' } : undefined),
			abortMarkedHistory: {
				baseline: new Map([
					['peer-zero', 2],
					['local', 9],
				]),
				from: new Map([
					['peer-zero', { sequence: 2, offset: 100 }],
					['local', { sequence: 9, offset: 5 }],
				]),
				recheckAt: new Map([
					['peer-zero', Infinity],
					['local', Infinity],
				]),
			},
		};
		assert.deepEqual(abortMarkedFrom(store, 0), { sequence: 2, offset: 100 });
		assert.deepEqual(abortMarkedFrom(store, undefined), { sequence: 9, offset: 5 });
	});

	it('delivers a re-delivered publish to a table without an audit log once', async () => {
		const Unaudited = table({
			table: 'RedeliveredPublishesUnaudited',
			database: 'redeliveredPublishes',
			attributes: [{ name: 'id', isPrimaryKey: true }, { name: 'n' }],
			audit: false,
		});
		const deliveries = [];
		const unauditedSubscription = await Unaudited.subscribe({ isCollection: true, omitCurrent: true });
		unauditedSubscription.on('data', (event) => {
			if (event.type === 'message') deliveries.push(`${event.id}:${event.value?.n}`);
		});
		try {
			const apply = (logKey, id, n) => {
				const context = { source: {}, sourceApply: true, timestamp: logKey };
				return transaction(context, async () => {
					const resource = await Unaudited.getResource(id, context);
					resource._writePublish(id, { n }, { isNotification: true, nodeId: peer, version: logKey });
				});
			};
			const logKey = originClock();
			await apply(logKey, 'sensor/13', 1);
			await apply(logKey, 'sensor/13', 1);
			const marker = originClock();
			await apply(marker, 'marker', 0);
			await waitFor(() => deliveries.includes('marker:0'), { timeout: 5000, message: 'marker not delivered' });
			assert.deepEqual(deliveries, ['sensor/13:1', 'marker:0']);
		} finally {
			unauditedSubscription.end();
		}
	});

	it('applies a re-delivered publish again when this node writes no abort markers', async () => {
		const prior = setAbortMarkersForTests(false);
		try {
			const logKey = originClock();
			await applyFrame(logKey, [{ id: 'sensor/11', n: 1 }]);
			await applyFrame(logKey, [{ id: 'sensor/11', n: 1 }]);
			await drain();
			assert.deepEqual(received, ['sensor/11:1', 'sensor/11:1']);
		} finally {
			setAbortMarkersForTests(prior ?? true);
		}
	});

	it('still delivers every local publish', async () => {
		await Topics.publish('local/1', { n: 1 });
		await Topics.publish('local/1', { n: 1 });
		await waitFor(() => received.length === 2, { timeout: 5000, message: `received ${received}` });
		assert.deepEqual(received, ['local/1:1', 'local/1:1']);
	});
});
