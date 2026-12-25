import assert from 'node:assert';
import { EventEmitter } from 'node:events';
import { decode, encode, pack } from 'msgpackr';
import { asBinary } from '#src/resources/asBinary';
import { table } from '#src/resources/databases';
import { getIdOfRemoteNode } from '#src/resources/nodeIdMapping';
import { positionBefore } from '#src/resources/subscriptionCheckpoint';
import { getThisNodeName } from '#src/server/nodeName';
import { buildLocalCapabilities } from '#src/pro/replication/protocolCapabilities';
import { databaseSubscriptions, replicateOverWS } from '#src/pro/replication/replicationConnection';
import { setReplicator } from '#src/pro/replication/replicator';

const SUBSCRIPTION_REQUEST = 129;
const GET_RECORD = 133;
const GET_RECORD_RESPONSE = 134;
const NODE_NAME = 140;
const SEQUENCE_ID_UPDATE = 143;
const COPY_START = 148;
const LEADER = 'snapshot-mark-leader';
const RELAY = 'snapshot-mark-relay';
const MARK = '+pass-1';
const isRocksDB = process.env.HARPER_STORAGE_ENGINE !== 'lmdb';

class Socket extends EventEmitter {
	readyState = 1;
	sent = [];
	closes = [];
	_socket = { bytesRead: 0, bytesWritten: 0, setMaxListeners() {} };
	send(data) {
		this.sent.push(data[0] > 127 ? decode(Buffer.from(data)) : Buffer.from(data));
	}
	close(code = 1000) {
		if (this.readyState === 3) return;
		this.closes.push(code);
		this.readyState = 3;
		this.emit('close', code, Buffer.from(''));
	}
	terminate() {
		this.close(1006);
	}
	ping() {}
	pause() {}
	resume() {}
}

async function until(predicate, what) {
	const end = Date.now() + 10_000;
	while (!predicate()) {
		assert.ok(Date.now() < end, `timed out waiting for ${what}`);
		await new Promise((resolve) => setTimeout(resolve, 10));
	}
}

(isRocksDB ? describe : describe.skip)(
	'A node that joined from a snapshot, asking its source over sockets',
	function () {
		this.timeout(30_000);
		const floor = Date.now() - 60_000;
		let socket;
		afterEach(() => socket?.close());

		/** A database stamped as a snapshot of `LEADER`, whose route still stands on the join start. */
		async function joinedDatabase(database) {
			const Rows = table({ database, table: 'Rows', audit: true, attributes: [{ name: 'id', isPrimaryKey: true }] });
			setReplicator(database, Rows, {});
			await until(() => databaseSubscriptions.get(database)?.auditStore, 'the subscription');
			const { auditStore, dbisDB } = Rows;
			const sourceId = getIdOfRemoteNode(LEADER, auditStore);
			const joined = { source: LEADER, node: getThisNodeName(), sourceId, ownNodeId: 9, floor, sourceCopies: MARK };
			auditStore.rootStore.putSync(Symbol.for('snapshot-join'), asBinary(pack(joined)));
			const seqKey = [Symbol.for('seq'), sourceId];
			dbisDB.putSync(seqKey, { seqId: positionBefore(floor), nodes: [] });
			const position = () => dbisDB.getSync(seqKey)?.seqId;

			/** Asks for the leader's route over a socket to `peer`, and returns the mark that request carried. */
			const ask = async (peer) => {
				socket?.close();
				socket = new Socket();
				const connection = new EventEmitter();
				connection.nodeSubscriptions = [{ name: LEADER, replicateByDefault: true }];
				connection.socket = socket;
				replicateOverWS(socket, { connection }, { name: peer, replicates: true });
				socket.emit('message', encode([NODE_NAME, peer, database, [], buildLocalCapabilities(90_000, false, true)]));
				const request = () => socket.sent.find((frame) => frame[0] === SUBSCRIPTION_REQUEST);
				await until(() => request() || socket.closes.length, `the request to ${peer}`);
				assert.deepStrictEqual(socket.closes, []);
				return request()[1][0].snapshotCopies;
			};
			const update = (seqId) => socket.emit('message', encode([SEQUENCE_ID_UPDATE, seqId]));
			const moveTo = async (seqId) => {
				update(seqId);
				await until(() => position() === seqId, `the route to reach ${seqId}`);
			};
			/** An idle source's update repeats the position the request resumed from. */
			const stayAt = async (seqId) => {
				update(seqId);
				// inbound messages settle in order, so this answer follows the update
				socket.emit('message', encode([GET_RECORD, 'settled', Rows.tableId, 'absent', 'Rows']));
				await until(() => socket.sent.some((frame) => frame[0] === GET_RECORD_RESPONSE), 'the update to settle');
				assert.strictEqual(position(), seqId);
			};
			return { ask, moveTo, stayAt };
		}

		it('still presents its mark to the source after a relay moved the route, until the source moves it', async () => {
			const { ask, moveTo, stayAt } = await joinedDatabase('snapshotMarkRelay');
			await ask(RELAY);
			await moveTo(floor + 5);
			assert.strictEqual(await ask(LEADER), MARK, 'the relay compared nothing');
			await stayAt(floor + 5);
			assert.strictEqual(await ask(LEADER), MARK);
			await moveTo(floor + 10);
			assert.strictEqual(await ask(LEADER), undefined, 'the source compared the mark and owed no copy');
		});

		it('still presents its mark when a relay is the first to move it, though the idle source had answered', async () => {
			const { ask, moveTo, stayAt } = await joinedDatabase('snapshotMarkIdleSource');
			assert.strictEqual(await ask(LEADER), MARK);
			await stayAt(positionBefore(floor));
			await ask(RELAY);
			await moveTo(floor + 5);
			assert.strictEqual(await ask(LEADER), MARK, 'the source may have received a copy since');
		});

		it('still presents its mark after the source began a copy and the link dropped before a row arrived', async () => {
			const { ask, moveTo } = await joinedDatabase('snapshotMarkCopy');
			await ask(RELAY);
			await moveTo(floor + 5);
			assert.strictEqual(await ask(LEADER), MARK);
			socket.emit('message', encode([COPY_START, floor + 20, 2]));
			await moveTo(floor + 20);
			assert.strictEqual(await ask(LEADER), MARK, 'a copy that has not finished settles nothing');
		});
	}
);
