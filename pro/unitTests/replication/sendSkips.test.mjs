/**
 * Records the send loop skips still advance the peer's resume cursor, so a skip that should have been a delivery is
 * silent, permanent loss (harper#4819). These cover the skip-driven sequence update, the skip counters
 * `cluster_status` reads, and the renamed-publisher case: a peer that subscribes to this node under a stale name
 * while excluding its current one, which used to skip every write made here.
 */
import assert from 'node:assert';
import { EventEmitter } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { decode, encode } from 'msgpackr';
import { table } from '#src/resources/databases';
import { server } from '#src/server/Server';
import { Decoder, getAuditResumeFloor, readAuditEntry } from '#src/resources/auditStore';
import { buildLocalCapabilities } from '#src/pro/replication/protocolCapabilities';
import { databaseSubscriptions, replicateOverWS } from '#src/pro/replication/replicationConnection';
import { setReplicator } from '#src/pro/replication/replicator';
import { getHDBNodeTable, getReplicationSharedStatus } from '#src/pro/replication/knownNodes';
import { applySharedStatus } from '#src/pro/replication/clusterStatus';
import { SKIP_REASONS } from '#src/pro/replication/sharedStatusSlots';
import {
	dropOwnOriginExclusion,
	originSkipReason,
	ownOriginCoverage,
	readSkipCounters,
	scanFailed,
	servesFailoverProxy,
	subscribesThisNode,
	skipCounterPosition,
	skippedSequenceUpdateTarget,
	WalkedCursor,
} from '#src/pro/replication/sendSkips';

const SUBSCRIPTION_REQUEST = 129;
const NODE_NAME = 140;
const SEQUENCE_ID_UPDATE = 143;
const SUBSCRIPTION_UPDATE = 147;

describe('send-side skips (harper#4819)', function () {
	describe('skippedSequenceUpdateTarget', () => {
		it('advertises the walked key once it is far enough past the last one sent', () => {
			assert.equal(skippedSequenceUpdateTarget(1000, 1200, 150), 1200);
			assert.equal(skippedSequenceUpdateTarget(undefined, 1200, 150), 1200);
		});

		it('advertises nothing within the gap of the last key sent', () => {
			assert.equal(skippedSequenceUpdateTarget(1000, 1100, 150), undefined);
			assert.equal(skippedSequenceUpdateTarget(1200, 1000, 150), undefined);
		});

		it('advertises nothing before the loop has walked past any transaction', () => {
			for (const walked of [undefined, 0, Infinity, NaN]) {
				assert.equal(skippedSequenceUpdateTarget(undefined, walked, 150), undefined);
			}
		});
	});

	describe('originSkipReason', () => {
		const direct = { ownLogRangeFailed: false, restrictedSendingOrigins: false, subscribesOwnData: true };
		it('reports a write made here that a subscription to this node does not cover', () => {
			assert.equal(originSkipReason(undefined, 0, 0, direct), 'uncovered-own-write');
			assert.equal(originSkipReason(false, 0, 0, direct), 'uncovered-own-write');
		});

		it('counts every deliberate or covered case as an ordinary origin skip', () => {
			// covered by a listed range, a range filtering a record out
			assert.equal(originSkipReason({ startTime: 5 }, 0, 0, direct), 'origin');
			// another node's write
			assert.equal(originSkipReason(false, 3, 0, direct), 'origin');
			// this node's own log failed and is excluded on purpose
			assert.equal(originSkipReason(false, 0, 0, { ...direct, ownLogRangeFailed: true }), 'origin');
			// a sharding-restricted subscription
			assert.equal(originSkipReason(undefined, 0, 0, { ...direct, restrictedSendingOrigins: true }), 'origin');
			// a failover proxy for another member
			assert.equal(originSkipReason(false, 0, 0, { ...direct, subscribesOwnData: false }), 'origin');
		});
	});

	describe('WalkedCursor', () => {
		it('promotes mid-pass only from a key-ordered range, and only keys read past', () => {
			const cursor = new WalkedCursor();
			cursor.startPass();
			cursor.read(1000, true);
			assert.equal(cursor.walked, 0, 'the transaction being read is not walked');
			cursor.read(1000, true);
			cursor.read(2000, true);
			assert.equal(cursor.walked, 1000);
		});

		it('does not carry a key a failed pass read into a later clean pass', () => {
			// pass 1 reads the first record of transaction 3000, then the scan fails and the range is dropped
			const cursor = new WalkedCursor();
			cursor.startPass();
			cursor.read(3000, true);
			cursor.endPass(false);
			cursor.dropRange();
			assert.equal(cursor.held, true);
			// the rebuilt range's clean pass reads only 2500
			cursor.startPass();
			cursor.read(2500, true);
			cursor.endPass(true);
			assert.equal(cursor.walked, 2500, 'never 3000, whose rest was not read');
			assert.equal(cursor.held, false);
		});

		it('gives back a pass’s mid-pass promotions when the scan stops short', () => {
			const cursor = new WalkedCursor();
			cursor.startPass();
			cursor.read(500, true);
			cursor.endPass(true);
			cursor.startPass();
			cursor.read(1000, true);
			cursor.read(2000, true);
			assert.equal(cursor.walked, 1000);
			// log A then stops at a corrupt frame inside transaction 1000's log: the pass proves nothing
			cursor.endPass(false);
			assert.equal(cursor.walked, 500);
		});

		it('does not promote mid-pass once the scan has failed', () => {
			const cursor = new WalkedCursor();
			cursor.startPass();
			cursor.read(1000, true);
			// log A failed after its first record of 1000; log B still yields 2000
			cursor.read(2000, false);
			assert.equal(cursor.walked, 0);
		});

		it('walks an append-order range only at the end of a clean pass', () => {
			const cursor = new WalkedCursor();
			cursor.startPass();
			cursor.read(2000, false);
			cursor.read(2100, false);
			assert.equal(cursor.walked, 0, 'a later-appended 1500 may still be unread');
			cursor.read(1500, false);
			cursor.endPass(true);
			assert.equal(cursor.walked, 2100);
		});

		it('holds after a dropped range until a clean pass reads a record', () => {
			const cursor = new WalkedCursor();
			cursor.startPass();
			cursor.read(1000, true);
			cursor.endPass(true);
			cursor.startPass();
			cursor.dropRange();
			cursor.startPass();
			cursor.endPass(true);
			assert.equal(cursor.held, true, 'an empty pass proves nothing');
			cursor.startPass();
			cursor.read(1200, true);
			cursor.endPass(true);
			assert.equal(cursor.held, false);
			assert.equal(cursor.walked, 1200);
		});
	});

	describe('scanFailed', () => {
		it('counts a corrupt stop and a failed log on any range, a failed exact start only on a boundary range', () => {
			assert.equal(scanFailed(undefined, false), false);
			assert.equal(scanFailed({ corruptFrameStop: { breaks: 1 } }, false), true);
			assert.equal(scanFailed({ failedLogs: new Set(['a']) }, false), true);
			assert.equal(scanFailed({ exactStartFailures: new Map([['a', 'missing']]) }, false), false);
			assert.equal(scanFailed({ exactStartFailures: new Map([['a', 'missing']]) }, true), true);
		});
	});

	describe('dropOwnOriginExclusion', () => {
		it('removes this node from an exclusion list that does not also list it', () => {
			const excluded = ['peer', 'this-node', 'relay'];
			assert.equal(dropOwnOriginExclusion(excluded, [{ name: 'this-node-old' }], 'this-node'), true);
			assert.deepEqual(excluded, ['peer', 'relay']);
		});

		it('leaves the list alone when this node is listed, absent, or unnamed', () => {
			const listed = ['peer', 'this-node'];
			assert.equal(dropOwnOriginExclusion(listed, [{ name: 'this-node' }], 'this-node'), false);
			assert.deepEqual(listed, ['peer', 'this-node']);
			const repeated = ['this-node', 'peer', 'this-node'];
			assert.equal(dropOwnOriginExclusion(repeated, [], 'this-node'), true);
			assert.deepEqual(repeated, ['peer']);
			assert.equal(dropOwnOriginExclusion('this-node', [], 'this-node'), false);
			const absent = ['peer'];
			assert.equal(dropOwnOriginExclusion(absent, [{ name: 'x' }], 'this-node'), false);
			assert.deepEqual(absent, ['peer']);
			assert.equal(dropOwnOriginExclusion(undefined, [], 'this-node'), false);
			assert.equal(dropOwnOriginExclusion(['peer'], [], undefined), false);
		});
	});

	describe('subscribesThisNode and servesFailoverProxy', () => {
		const urls = { self: 'wss://self:9933', stale: 'wss://self:9933', other: 'wss://other:9933' };
		const urlOf = (name) => urls[name];
		it('reads a stale name of this node as a subscription to its own data', () => {
			assert.equal(subscribesThisNode(['self'], 'self', urlOf), true);
			assert.equal(subscribesThisNode(['stale'], 'self', urlOf), true);
			assert.equal(subscribesThisNode(['unknown'], 'self', urlOf), true);
		});

		it('reads a subscription naming another member with its own address as a relay', () => {
			assert.equal(subscribesThisNode(['other'], 'self', urlOf), false);
			assert.equal(subscribesThisNode(['stale', 'other'], 'self', urlOf), false);
			assert.equal(subscribesThisNode([], 'self', urlOf), false);
		});

		it('matches this node by its configured address when its own row has none', () => {
			const onlyStale = (name) => (name === 'stale' ? 'wss://self:9933' : undefined);
			assert.equal(subscribesThisNode(['stale'], 'self', onlyStale, 'wss://self:9933'), true);
			assert.equal(subscribesThisNode(['stale'], 'self', onlyStale, 'wss://elsewhere:9933'), false);
			// the same host spelled with another scheme or a trailing path is still this node
			assert.equal(subscribesThisNode(['stale'], 'self', onlyStale, 'https://self:9933/'), true);
			assert.equal(subscribesThisNode(['stale'], 'self', onlyStale, 'self:9933'), true);
		});

		it('tells a failover proxy session from a direct one', () => {
			const rows = { b: 'wss://b:9933', stale: 'wss://a:9933' };
			const rowUrl = (name) => rows[name];
			const dialed = { url: 'wss://a:9933', configuredNodeName: 'a' };
			assert.equal(servesFailoverProxy({ ...dialed, nodeSubscriptions: [{ name: 'b' }] }, rowUrl), true);
			assert.equal(servesFailoverProxy({ ...dialed, nodeSubscriptions: [{ name: 'a' }] }, rowUrl), false);
			// a stale name of the dialed node, or one with no address of its own, is not another member
			assert.equal(servesFailoverProxy({ ...dialed, nodeSubscriptions: [{ name: 'stale' }] }, rowUrl), false);
			assert.equal(servesFailoverProxy({ ...dialed, nodeSubscriptions: [{ name: 'unknown' }] }, rowUrl), false);
			assert.equal(servesFailoverProxy({ nodeSubscriptions: [{ name: 'b' }] }, rowUrl), false);
			assert.equal(servesFailoverProxy(undefined, rowUrl), false);
		});
	});

	describe('ownOriginCoverage', () => {
		it('reads a listed, excluded and unlisted own id', () => {
			assert.equal(ownOriginCoverage([{ startTime: 1 }], 0, false), 'covered');
			assert.equal(ownOriginCoverage([false], 0, true), 'excluded');
			assert.equal(ownOriginCoverage([undefined, { startTime: 1 }], 0, false), 'unlisted');
			// an exclusion list includes every origin it does not name
			assert.equal(ownOriginCoverage([undefined, { startTime: 1 }], 0, true), 'covered');
		});
	});

	describe('skip counters', () => {
		it('are omitted for a link that skipped nothing and reported by reason otherwise', () => {
			const status = new Float64Array(64);
			assert.equal(readSkipCounters(status), undefined);
			status[skipCounterPosition('origin')] = 12;
			status[skipCounterPosition('uncovered-own-write')] = 3;
			assert.deepEqual(readSkipCounters(status), { 'origin': 12, 'uncovered-own-write': 3 });
			const socket = {};
			applySharedStatus(socket, status);
			assert.deepEqual(socket.skippedRecords, { 'origin': 12, 'uncovered-own-write': 3 });
		});

		it('occupy one distinct slot per reason', () => {
			const positions = SKIP_REASONS.map(skipCounterPosition);
			assert.equal(new Set(positions).size, SKIP_REASONS.length);
			assert.ok(Math.max(...positions) < 64);
		});
	});

	describe('a peer subscribing to this node under a stale name', function () {
		this.timeout(20_000);
		const sockets = [];
		let Records, Others, auditStore, floorStart;
		const database = 'sendSkipsRename';
		const peer = 'rename-peer';
		const staleName = 'publisher-before-rename';

		class Socket extends EventEmitter {
			readyState = 1;
			sent = [];
			_socket = Object.assign(new EventEmitter(), { bytesRead: 0, bytesWritten: 0, writableNeedDrain: false });
			send(data) {
				this.sent.push(data[0] > 127 ? decode(Buffer.from(data)) : Buffer.from(data));
			}
			close(code = 1000, reason = '') {
				if (this.readyState === 3) return;
				this.readyState = 3;
				this.emit('close', code, Buffer.from(reason));
			}
			terminate() {
				this.close(1006);
			}
			ping() {}
			pause() {}
			resume() {}
		}

		async function until(predicate, description) {
			const deadline = Date.now() + 10_000;
			while (!predicate()) {
				assert.ok(Date.now() < deadline, description);
				await delay(10);
			}
		}

		function rows(socket) {
			const ids = [];
			for (const frame of socket.sent) {
				if (!Buffer.isBuffer(frame)) continue;
				const decoder = new Decoder(frame.buffer, frame.byteOffset, frame.byteLength);
				decoder.position = 8;
				while (decoder.position < frame.length) {
					const length = decoder.readInt();
					const offset = decoder.position;
					decoder.position += length;
					if (length === 9 && frame[offset] === 11) continue;
					ids.push(readAuditEntry(frame, offset, offset + length).recordId);
				}
			}
			return ids;
		}

		// The resume cursor a subscriber persists from this socket: the highest key of a sequence update, whether sent
		// on its own (SEQUENCE_ID_UPDATE) or at the end of a record frame (REMOTE_SEQUENCE_UPDATE).
		function resumeCursor(socket) {
			let cursor = 0;
			for (const frame of socket.sent) {
				if (!Buffer.isBuffer(frame)) {
					if (frame[0] === SEQUENCE_ID_UPDATE && frame[1] > cursor) cursor = frame[1];
					continue;
				}
				const decoder = new Decoder(frame.buffer, frame.byteOffset, frame.byteLength);
				decoder.position = 8;
				while (decoder.position < frame.length) {
					const length = decoder.readInt();
					const offset = decoder.position;
					decoder.position += length;
					if (length === 9 && frame[offset] === 11) cursor = Math.max(cursor, frame.readDoubleBE(offset + 1));
				}
			}
			return cursor;
		}

		// `excluded` undefined sends a request without an exclusion list, as a peer that only lists origins does
		async function subscribe(excluded, startTime = floorStart, subscribedName = staleName) {
			const socket = new Socket();
			sockets.push(socket);
			replicateOverWS(socket, {}, { name: peer, replicates: true });
			socket.emit('message', encode([NODE_NAME, peer, database, [], buildLocalCapabilities(90_000, false, true)]));
			await until(() => socket.sent.some((frame) => frame[0] === NODE_NAME), 'handshake');
			const subscriptions = [{ name: subscribedName, startTime, tables: ['Records'], replicateByDefault: false }];
			socket.emit(
				'message',
				encode(excluded ? [SUBSCRIPTION_REQUEST, subscriptions, excluded] : [SUBSCRIPTION_REQUEST, subscriptions])
			);
			return socket;
		}

		const skipCounters = () => readSkipCounters(getReplicationSharedStatus(auditStore, database, peer));

		before(async () => {
			Records = table({ database, table: 'Records', audit: true, attributes: [{ name: 'id', isPrimaryKey: true }] });
			Others = table({ database, table: 'Others', audit: true, attributes: [{ name: 'id', isPrimaryKey: true }] });
			setReplicator(database, Records, {});
			await until(() => databaseSubscriptions.get(database)?.auditStore, 'database subscription');
			auditStore = Records.auditStore;
			floorStart = getAuditResumeFloor(auditStore);
			await delay(5);
			// written here, so carried under this node's id 0 while the stale name maps to another id
			await Records.put('first', { id: 'first' });
			await Records.put('second', { id: 'second' });
		});

		afterEach(() => {
			for (const socket of sockets.splice(0)) socket.close();
		});

		it('still sends this node’s writes when the peer excludes this node’s current name', async () => {
			const socket = await subscribe([peer, server.hostname]);
			await until(
				() => rows(socket).includes('first') && rows(socket).includes('second'),
				'writes made here reach the peer despite the stale exclusion'
			);
			assert.equal(skipCounters()?.['uncovered-own-write'], undefined);
		});

		it('loses nothing across a reconnect that resumes from the cursor the peer persisted', async () => {
			// the incident's shape: a stale exclusion, then a restart that resumes from the persisted cursor
			const first = await subscribe([peer, server.hostname]);
			await until(() => resumeCursor(first) > floorStart, 'the peer is given a resume cursor');
			await delay(400); // past a skip-timer period
			const cursor = resumeCursor(first);
			const delivered = new Set(rows(first));
			first.close(1006);
			await Records.put('after-restart', { id: 'after-restart' });
			const second = await subscribe([peer, server.hostname], cursor);
			await until(() => rows(second).includes('after-restart'), 'the resumed session replicates new writes');
			for (const id of rows(second)) delivered.add(id);
			for (const id of ['first', 'second', 'after-restart'])
				assert.ok(delivered.has(id), `${id} was skipped past: cursor ${cursor}, delivered ${[...delivered]}`);
		});

		it('ignores a live update that excludes this node’s current name', async () => {
			const socket = await subscribe([peer]);
			await until(() => rows(socket).includes('first'), 'initial writes reach the peer');
			socket.emit('message', encode([SUBSCRIPTION_UPDATE, { excludeNodes: [server.hostname] }]));
			await delay(50);
			await Records.put('after-update', { id: 'after-update' });
			await until(() => rows(socket).includes('after-update'), 'a write after the update still reaches the peer');
		});

		it('sends this node’s writes under a bare rename, which an exclusion list includes by default', async () => {
			const socket = await subscribe([peer]);
			await until(() => rows(socket).includes('first') && rows(socket).includes('second'), 'writes reach the peer');
		});

		it('advertises a skipped run only through keys it walked, and counts it', async () => {
			const socket = await subscribe([peer]);
			await until(() => rows(socket).includes('second'), 'covered writes reach the peer');
			const sentBefore = socket.sent.length;
			// a table outside the subscription: its records are walked and skipped, past the timer's minimum gap
			await delay(200);
			let lastKey;
			for (let i = 0; i < 5; i++) {
				await Others.put(`other-${i}`, { id: `other-${i}` });
			}
			for (const entry of auditStore.getRange({ start: floorStart, log: 'local' })) lastKey = entry.txnLogKey;
			await until(
				() => socket.sent.slice(sentBefore).some((frame) => frame[0] === SEQUENCE_ID_UPDATE),
				'the skip timer sends a sequence update'
			);
			const updates = socket.sent.slice(sentBefore).filter((frame) => frame[0] === SEQUENCE_ID_UPDATE);
			assert.ok(
				updates.every((frame) => frame[1] <= lastKey),
				`an update passed the log: ${updates}, ${lastKey}`
			);
			assert.ok(skipCounters()?.table >= 5, `table skips counted: ${JSON.stringify(skipCounters())}`);
			assert.ok(!rows(socket).some((id) => String(id).startsWith('other-')));
		});

		it('never lists the node it subscribes to among the origins it excludes, under any name', async () => {
			const renamed = 'publisher-after-rename';
			const socket = new Socket();
			sockets.push(socket);
			const connection = new EventEmitter();
			connection.socket = socket;
			// subscribed under the name its row had before the rename; the main thread's exclusion set, built from every
			// hdb_nodes row, has picked up the row the renamed node announced since
			connection.nodeSubscriptions = [{ name: staleName, replicateByDefault: true }];
			connection.exclusionOrigins = [renamed, 'relay-origin'];
			// the peer authenticated under its new name; a mismatch of the configured name alone is refused at the handshake
			replicateOverWS(socket, { connection }, { name: renamed, replicates: true });
			socket.emit('message', encode([NODE_NAME, renamed, database, [], buildLocalCapabilities(90_000, false, true)]));
			await until(() => socket.sent.some((frame) => frame[0] === SUBSCRIPTION_REQUEST), 'subscription request');
			const [, subscriptions, excluded] = socket.sent.find((frame) => frame[0] === SUBSCRIPTION_REQUEST);
			assert.equal(subscriptions[0].name, staleName);
			assert.ok(!excluded.includes(renamed), `the connected node is excluded: ${excluded}`);
			assert.ok(excluded.includes('relay-origin'), `other origins are still excluded: ${excluded}`);
			// the main thread's recomputed set, pushed live, is filtered the same way
			connection.emit('exclusion-origins-updated', [renamed, 'relay-origin', 'another-origin']);
			await until(() => socket.sent.some((frame) => frame[0] === SUBSCRIPTION_UPDATE), 'subscription update');
			const updates = socket.sent.filter((frame) => frame[0] === SUBSCRIPTION_UPDATE);
			assert.ok(updates.some((frame) => frame[1].excludeNodes?.includes('another-origin')));
			assert.ok(!updates.some((frame) => frame[1].excludeNodes?.includes(renamed)), JSON.stringify(updates));
		});

		it('keeps a failover proxy’s exclusion of this node, whose writes reach the peer directly', async () => {
			const failedNode = 'failover-origin';
			await getHDBNodeTable().put(failedNode, { name: failedNode, url: 'wss://failover-origin.test:9933' });
			try {
				const socket = await subscribe([peer, server.hostname], floorStart, failedNode);
				await delay(1000);
				assert.deepEqual(rows(socket), [], 'this node’s writes stay off the proxy');
				assert.equal(
					skipCounters()?.['uncovered-own-write'],
					undefined,
					'a proxy’s exclusion is not an own-origin skip'
				);
			} finally {
				await getHDBNodeTable().delete(failedNode);
			}
		});

		it('keeps the relay excluded on a failover proxy session it dials', async () => {
			const relay = 'failover-relay';
			const socket = new Socket();
			sockets.push(socket);
			const connection = new EventEmitter();
			connection.socket = socket;
			// dialed under the relay's name for the data of a node that went down, which has an address of its own
			connection.url = 'wss://failover-relay.test:9933';
			connection.configuredNodeName = relay;
			connection.nodeSubscriptions = [{ name: 'failed-node', replicateByDefault: true }];
			connection.exclusionOrigins = [relay];
			await getHDBNodeTable().put('failed-node', { name: 'failed-node', url: 'wss://failed-node.test:9933' });
			try {
				replicateOverWS(socket, { connection }, { name: relay, replicates: true });
				socket.emit('message', encode([NODE_NAME, relay, database, [], buildLocalCapabilities(90_000, false, true)]));
				await until(() => socket.sent.some((frame) => frame[0] === SUBSCRIPTION_REQUEST), 'subscription request');
				const [, , excluded] = socket.sent.find((frame) => frame[0] === SUBSCRIPTION_REQUEST);
				assert.ok(excluded.includes(relay), `the relay must stay excluded: ${excluded}`);
			} finally {
				await getHDBNodeTable().delete('failed-node');
			}
		});

		it('never advances the cursor over a listing-only subscription that leaves this node out without counting it', async () => {
			const socket = await subscribe(undefined);
			// past several skip-timer periods
			await delay(1500);
			assert.deepEqual(rows(socket), [], 'nothing this subscription does not cover is sent');
			// A multi-log (RocksDB) sender reads only the stale name's log, so it walks nothing and the cursor holds; a
			// single-log (LMDB) sender walks this node's writes and skips them, and the skips that advance the cursor show.
			const updates = socket.sent.filter((frame) => frame[0] === SEQUENCE_ID_UPDATE);
			if (auditStore.reusableIterable === true) {
				assert.deepEqual(updates, [], 'nothing walked, so no cursor advance');
				assert.equal(skipCounters()?.['uncovered-own-write'], undefined, 'nothing walked, nothing skipped');
			} else {
				assert.ok(updates.length > 0, 'the skips advance the cursor');
				assert.ok(
					skipCounters()?.['uncovered-own-write'] >= 2,
					`uncovered-own-write skips must be counted: ${JSON.stringify(skipCounters())}`
				);
			}
		});
	});
});
