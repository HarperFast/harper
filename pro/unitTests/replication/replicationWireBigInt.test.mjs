import assert from 'node:assert';
import { EventEmitter } from 'node:events';
import sinon from 'sinon';
import { decode as bareDecode, encode as bareEncode, Packr } from 'msgpackr';
import { createStructon } from 'structon';
import { setHdbBasePath } from '#src/utility/environment/environmentManager';
import { table } from '#src/resources/databases';
import { getIdOfRemoteNode } from '#src/resources/nodeIdMapping';
import { server } from '#src/server/Server';
import harperLogger from '#src/utility/logging/harper_logger';
import { buildLocalCapabilities } from '#src/pro/replication/protocolCapabilities';
import { CopyStallTracker } from '#src/pro/replication/copyStall';
import { databaseSubscriptions, replicateOverWS } from '#src/pro/replication/replicationConnection';
import { setReplicator } from '#src/pro/replication/replicator';

const StructonPackr = createStructon(Packr);

const SUBSCRIPTION_REQUEST = 129;
const TABLE_FIXED_STRUCTURE = 132;
const GET_RECORD = 133;
const GET_RECORD_RESPONSE = 134;
const OPERATION_REQUEST = 136;
const OPERATION_RESPONSE = 137;
const NODE_NAME = 140;
const DB_SCHEMA = 145;
const COPY_START = 148;
const COPY_COMPLETE = 149;

const OVERFLOW_BIGINTS = [2n ** 70n + 1n, -(2n ** 64n + 1n), 2n ** 64n, -(2n ** 63n) - 1n];

const IN_RANGE_BIGINTS = [-(2n ** 63n), -1n, 0n, 1n, 2n ** 63n - 1n, 2n ** 63n, 2n ** 64n - 1n];

class FakeSocket extends EventEmitter {
	readyState = 1;
	sent = [];
	rawSent = [];
	closes = [];
	_socket = Object.assign(new EventEmitter(), {
		bytesRead: 0,
		bytesWritten: 0,
		writableNeedDrain: false,
		setMaxListeners() {},
	});
	send(data) {
		const raw = Buffer.from(data);
		this.rawSent.push(raw);
		this.sent.push(raw[0] > 127 ? bareDecode(raw) : raw);
	}
	close(code = 1000, reason = '') {
		this.closes.push({ code, reason: String(reason) });
		if (this.readyState === 3) return;
		this.readyState = 3;
		this.emit('close', code, Buffer.from(String(reason)));
	}
	terminate() {
		this.close(1006);
	}
	ping() {}
	pause() {}
	resume() {}
}

function makeConnection(socket, nodeSubscriptions, copyStall = new CopyStallTracker(5)) {
	return Object.assign(new EventEmitter(), {
		socket,
		nodeSubscriptions,
		copyStall,
		blobGapGeneration: 0,
		reportStuckCopy() {},
		forceReconnect() {},
	});
}

async function until(predicate, description, timeoutMs = 15_000) {
	const deadline = Date.now() + timeoutMs;
	while (!predicate()) {
		assert.ok(Date.now() < deadline, `timed out waiting for ${description}`);
		await new Promise((resolve) => setTimeout(resolve, 10));
	}
}

describe('replication wire BigInt extension', function () {
	this.timeout(30_000);
	const DB = 'replicationWireBigInt';
	const PEER = 'bigint-wire-peer';
	let BigIntRecords;
	const sockets = [];

	before(async () => {
		setHdbBasePath(process.env.STORAGE_PATH);
		BigIntRecords = table({
			database: DB,
			table: 'BigIntRecords',
			audit: true,
			attributes: [
				{ name: 'id', isPrimaryKey: true, type: 'BigInt' },
				{ name: 'label', type: 'String' },
			],
		});
		for (const key of [...OVERFLOW_BIGINTS, ...IN_RANGE_BIGINTS]) {
			await BigIntRecords.put(key, { id: key, label: `v:${key}` });
		}
		setReplicator(DB, BigIntRecords, {});
		await until(() => databaseSubscriptions.get(DB)?.auditStore, 'database subscription');
	});

	afterEach(() => {
		sinon.restore();
		while (sockets.length) sockets.pop().close(1000);
	});

	function track(socket) {
		sockets.push(socket);
		return socket;
	}

	it('confirms bare msgpackr encode rejects the overflow BigInt keys (control)', () => {
		for (const key of OVERFLOW_BIGINTS) {
			assert.throws(() => bareEncode([GET_RECORD, 1, 1, key, 'BigIntRecords']), /useBigIntExtension/);
		}
	});

	it('encodes SUBSCRIPTION_REQUEST and COPY_START stall key for persisted >64-bit copy cursors without closing 1011', async () => {
		const peerNodeId = getIdOfRemoteNode(PEER, BigIntRecords.auditStore);
		const dbisDB = BigIntRecords.dbisDB;
		try {
			for (const key of OVERFLOW_BIGINTS) {
				await dbisDB.put([Symbol.for('copyCursor'), peerNodeId], {
					copyStartTime: 1000,
					currentTable: 'BigIntRecords',
					afterKey: key,
					copyOrder: 1,
				});
				const copyStall = new CopyStallTracker(5);
				const socket = track(new FakeSocket());
				const connection = makeConnection(
					socket,
					[{ name: PEER, url: 'ws://peer:9933', replicateByDefault: true }],
					copyStall
				);
				replicateOverWS(socket, { database: DB, connection }, { name: PEER, replicates: true });
				socket.emit('message', bareEncode([NODE_NAME, PEER, DB, [], buildLocalCapabilities(90_000, false, true)]));
				await until(
					() => socket.sent.some((frame) => frame[0] === SUBSCRIPTION_REQUEST),
					`SUBSCRIPTION_REQUEST for ${key}`
				);
				assert.deepStrictEqual(socket.closes, [], `socket closed on SUBSCRIPTION_REQUEST for ${key}`);
				const subIdx = socket.sent.findIndex((frame) => frame[0] === SUBSCRIPTION_REQUEST);
				// Raw bytes decode via bare msgpackr decode (mixed-version proof).
				const decoded = bareDecode(socket.rawSent[subIdx]);
				assert.strictEqual(decoded[1][0].copyResume.afterKey, key);

				socket.emit('message', bareEncode([COPY_START, 1000, 1]));
				await until(() => copyStall.startKey !== undefined, `COPY_START stall tracking for ${key}`);
				assert.deepStrictEqual(socket.closes, [], `socket closed on COPY_START for ${key}`);
				assert.notStrictEqual(copyStall.startKey, 'fresh');
				socket.close(1000);
			}
		} finally {
			await dbisDB.remove([Symbol.for('copyCursor'), peerNodeId]);
		}
	});

	it('finalizes a full copy of >64-bit BigInt primary keys without copy-cursor flush failures', async () => {
		const SRC_DB = 'bigintCopySrc';
		const DST_DB = 'bigintCopyDst';
		const SRC_PEER = 'bigint-copy-leader';
		const SrcTable = table({
			database: SRC_DB,
			table: 'BigIntCopyTable',
			audit: true,
			attributes: [
				{ name: 'id', isPrimaryKey: true, type: 'BigInt' },
				{ name: 'label', type: 'String' },
			],
		});
		const DstTable = table({
			database: DST_DB,
			table: 'BigIntCopyTable',
			audit: true,
			attributes: [
				{ name: 'id', isPrimaryKey: true, type: 'BigInt' },
				{ name: 'label', type: 'String' },
			],
		});
		for (const key of OVERFLOW_BIGINTS) {
			await SrcTable.put(key, { id: key, label: `copied:${key}` });
		}
		setReplicator(SRC_DB, SrcTable, {});
		setReplicator(DST_DB, DstTable, {});
		await until(
			() => databaseSubscriptions.get(SRC_DB)?.auditStore && databaseSubscriptions.get(DST_DB)?.auditStore,
			'copy database subscriptions'
		);

		const flushWarnings = [];
		const replicationLog = harperLogger.forComponent('replication');
		const origWarn = replicationLog.warn;
		sinon.stub(replicationLog, 'warn').callsFake(function (...args) {
			if (args.some((arg) => typeof arg === 'string' && arg.includes('copy cursor flush failed'))) {
				flushWarnings.push(args);
			}
			return origWarn?.apply(this, args);
		});

		const copyStall = new CopyStallTracker(5);
		const leaderSocket = track(new FakeSocket());
		const followerSocket = track(new FakeSocket());
		const wirePackr = new Packr({ useRecords: false, useBigIntExtension: true });
		const rewriteFrame = (raw, fromDb, toDb, fromSubName, toSubName) => {
			if (raw[0] <= 127) return raw;
			const frame = bareDecode(raw);
			if (frame[0] === NODE_NAME && frame[2] === fromDb) {
				frame[2] = toDb;
				if (fromSubName && frame[1] === fromSubName) frame[1] = toSubName;
				return wirePackr.pack(frame);
			}
			if (frame[0] === DB_SCHEMA && frame[2] === fromDb) {
				frame[2] = toDb;
				return wirePackr.pack(frame);
			}
			if (fromSubName && frame[0] === SUBSCRIPTION_REQUEST && Array.isArray(frame[1])) {
				for (const sub of frame[1]) {
					if (sub.name === fromSubName) sub.name = toSubName;
				}
				return wirePackr.pack(frame);
			}
			return raw;
		};
		const origLeaderSend = leaderSocket.send.bind(leaderSocket);
		leaderSocket.send = (data) => {
			origLeaderSend(data);
			const forwarded = rewriteFrame(Buffer.from(data), SRC_DB, DST_DB, server.hostname, SRC_PEER);
			setImmediate(() => {
				if (followerSocket.readyState === 1) followerSocket.emit('message', forwarded);
			});
		};
		const origFollowerSend = followerSocket.send.bind(followerSocket);
		followerSocket.send = (data) => {
			origFollowerSend(data);
			const raw = Buffer.from(data);
			let forwarded = rewriteFrame(raw, DST_DB, SRC_DB, SRC_PEER, server.hostname);
			if (forwarded[0] > 127) {
				const frame = bareDecode(forwarded);
				if (frame[0] === NODE_NAME && frame[1] === server.hostname) {
					frame[1] = 'bigint-copy-follower';
					forwarded = wirePackr.pack(frame);
				}
			}
			setImmediate(() => {
				if (leaderSocket.readyState === 1) leaderSocket.emit('message', forwarded);
			});
		};

		replicateOverWS(leaderSocket, {}, { name: 'bigint-copy-follower', replicates: true });
		const connection = makeConnection(
			followerSocket,
			[{ name: SRC_PEER, url: 'ws://leader:9933', isLeader: true, replicateByDefault: true }],
			copyStall
		);
		replicateOverWS(followerSocket, { database: DST_DB, connection }, { name: SRC_PEER, replicates: true });

		// Kick off handshake from follower -> leader (leader responds with its own NODE_NAME).
		leaderSocket.emit(
			'message',
			bareEncode([NODE_NAME, 'bigint-copy-follower', SRC_DB, [], buildLocalCapabilities(90_000, false, true)])
		);

		const leaderNodeId = getIdOfRemoteNode(SRC_PEER, DstTable.auditStore);
		await until(
			() =>
				leaderSocket.sent.some((frame) => frame[0] === COPY_COMPLETE) &&
				OVERFLOW_BIGINTS.every((key) => DstTable.primaryStore.getSync(key)?.label === `copied:${key}`) &&
				DstTable.dbisDB.getSync([Symbol.for('copyCursor'), leaderNodeId]) === undefined &&
				copyStall.startKey === undefined,
			'full copy of >64-bit BigInt rows to finalize and clear its cursor'
		);
		assert.deepStrictEqual(flushWarnings, [], 'copy cursor flush must not fail on >64-bit BigInt keys');
		assert.deepStrictEqual(followerSocket.closes, [], 'follower socket must not close during BigInt copy');
		assert.deepStrictEqual(leaderSocket.closes, [], 'leader socket must not close during BigInt copy');
	});

	it('encodes and round-trips GET_RECORD for >64-bit and boundary BigInt keys', async () => {
		const clientSocket = track(new FakeSocket());
		const serverSocket = track(new FakeSocket());
		const clientSession = replicateOverWS(clientSocket, { database: DB }, { name: PEER, replicates: true });
		replicateOverWS(serverSocket, {}, { name: PEER, replicates: true });
		serverSocket.emit('message', bareEncode([NODE_NAME, PEER, DB, [], buildLocalCapabilities(90_000, false, true)]));
		await until(() => serverSocket.sent.some((frame) => frame[0] === NODE_NAME), 'server handshake');

		for (const key of [...OVERFLOW_BIGINTS, 2n ** 63n, -(2n ** 63n)]) {
			const beforeClient = clientSocket.rawSent.length;
			const pending = clientSession.getRecord({ table: BigIntRecords, id: key });
			pending.catch(() => {});
			await until(() => clientSocket.rawSent.length > beforeClient, `GET_RECORD send for ${key}`);
			const rawReq = clientSocket.rawSent[beforeClient];
			const decodedReq = bareDecode(rawReq);
			assert.strictEqual(decodedReq[0], GET_RECORD);
			assert.strictEqual(decodedReq[3], key);

			const requestId = decodedReq[1];
			serverSocket.emit('message', rawReq);
			await until(
				() => serverSocket.sent.some((frame) => frame[0] === GET_RECORD_RESPONSE && frame[1] === requestId),
				`GET_RECORD_RESPONSE for ${key}`
			);
			const respIdx = serverSocket.sent.findIndex(
				(frame) => frame[0] === GET_RECORD_RESPONSE && frame[1] === requestId
			);
			const decodedResp = bareDecode(serverSocket.rawSent[respIdx]);
			assert.strictEqual(decodedResp[2]?.error, undefined);
			const structFrame = serverSocket.sent.find((frame) => frame[0] === TABLE_FIXED_STRUCTURE);
			assert.ok(structFrame, 'server must announce TABLE_FIXED_STRUCTURE');
			const tableDecoder = new StructonPackr({
				useBigIntExtension: true,
				freezeData: true,
				typedStructs: structFrame[1].typedStructs,
				structures: structFrame[1].structures,
			});
			const record = tableDecoder.decode(decodedResp[2].value);
			assert.strictEqual(record.id, key);
			assert.strictEqual(record.label, `v:${key}`);
		}
	});

	it('encodes OPERATION_REQUEST and OPERATION_RESPONSE carrying >64-bit BigInt keys', async () => {
		const origOperation = server.operation;
		try {
			const socket = track(new FakeSocket());
			const session = replicateOverWS(socket, {}, { name: PEER, replicates: true });
			for (const key of OVERFLOW_BIGINTS) {
				const before = socket.rawSent.length;
				const pending = session.sendOperation(
					{
						operation: 'record_lock_delegate',
						database: DB,
						table: 'BigIntRecords',
						key,
						generation: 1,
						leaseMs: 5000,
					},
					2000
				);
				pending.catch(() => {});
				await until(() => socket.rawSent.length > before, `OPERATION_REQUEST for ${key}`);
				const decoded = bareDecode(socket.rawSent[before]);
				assert.strictEqual(decoded[0], OPERATION_REQUEST);
				assert.strictEqual(decoded[1].key, key);
			}

			const answerSocket = track(new FakeSocket());
			replicateOverWS(answerSocket, {}, { name: PEER, replicates: true });
			const wirePackr = new Packr({ useRecords: false, useBigIntExtension: true });
			for (const key of OVERFLOW_BIGINTS) {
				server.operation = () => Promise.resolve({ granted: true, key });
				const before = answerSocket.rawSent.length;
				answerSocket.emit(
					'message',
					wirePackr.pack([OPERATION_REQUEST, { operation: 'record_lock_delegate', key, requestId: 99 }])
				);
				await until(() => answerSocket.rawSent.length > before, `OPERATION_RESPONSE for ${key}`);
				const decoded = bareDecode(answerSocket.rawSent[before]);
				assert.strictEqual(decoded[0], OPERATION_RESPONSE);
				assert.strictEqual(decoded[1].granted, true);
				assert.strictEqual(decoded[1].key, key);
				assert.deepStrictEqual(answerSocket.closes, []);
			}
		} finally {
			server.operation = origOperation;
		}
	});

	it('encodes captured wire frames for 64-bit-range BigInts and ordinary keys byte-identically to bare encode', async () => {
		const socket = track(new FakeSocket());
		const session = replicateOverWS(socket, { database: DB }, { name: PEER, replicates: true });
		const inRangeValues = [...IN_RANGE_BIGINTS, 'plain-key', 42, null];

		for (const key of inRangeValues) {
			const beforeGet = socket.rawSent.length;
			const pendingGet = session.getRecord({ table: BigIntRecords, id: key });
			pendingGet.catch(() => {});
			await until(() => socket.rawSent.length > beforeGet, `GET_RECORD byte-identity for ${String(key)}`);
			const rawGet = socket.rawSent[beforeGet];
			const decodedGet = bareDecode(rawGet);
			const expectedGet = Buffer.from(
				bareEncode([GET_RECORD, decodedGet[1], BigIntRecords.tableId, key, 'BigIntRecords'])
			);
			assert.strictEqual(Buffer.compare(rawGet, expectedGet), 0, `GET_RECORD bytes drifted for ${String(key)}`);

			const beforeOp = socket.rawSent.length;
			const pendingOp = session.sendOperation(
				{ operation: 'record_lock_delegate', database: DB, table: 'BigIntRecords', key, generation: 1, leaseMs: 5000 },
				2000
			);
			pendingOp.catch(() => {});
			await until(() => socket.rawSent.length > beforeOp, `OPERATION_REQUEST byte-identity for ${String(key)}`);
			const rawOp = socket.rawSent[beforeOp];
			const decodedOp = bareDecode(rawOp);
			const expectedOp = Buffer.from(
				bareEncode([
					OPERATION_REQUEST,
					{
						operation: 'record_lock_delegate',
						database: DB,
						table: 'BigIntRecords',
						key,
						generation: 1,
						leaseMs: 5000,
						requestId: decodedOp[1].requestId,
					},
				])
			);
			assert.strictEqual(Buffer.compare(rawOp, expectedOp), 0, `OPERATION_REQUEST bytes drifted for ${String(key)}`);
		}

		// Also verify SUBSCRIPTION_REQUEST with an in-range BigInt copyResume.afterKey.
		const peerNodeId = getIdOfRemoteNode(PEER, BigIntRecords.auditStore);
		const dbisDB = BigIntRecords.dbisDB;
		try {
			for (const key of [-(2n ** 63n), 2n ** 63n, 2n ** 64n - 1n]) {
				await dbisDB.put([Symbol.for('copyCursor'), peerNodeId], {
					copyStartTime: 1000,
					currentTable: 'BigIntRecords',
					afterKey: key,
					copyOrder: 1,
				});
				const subSocket = track(new FakeSocket());
				const connection = makeConnection(subSocket, [{ name: PEER, url: 'ws://peer:9933', replicateByDefault: true }]);
				replicateOverWS(subSocket, { database: DB, connection }, { name: PEER, replicates: true });
				subSocket.emit('message', bareEncode([NODE_NAME, PEER, DB, [], buildLocalCapabilities(90_000, false, true)]));
				await until(
					() => subSocket.sent.some((frame) => frame[0] === SUBSCRIPTION_REQUEST),
					`SUBSCRIPTION_REQUEST for ${key}`
				);
				const subIdx = subSocket.sent.findIndex((frame) => frame[0] === SUBSCRIPTION_REQUEST);
				const rawSub = subSocket.rawSent[subIdx];
				const decodedSub = bareDecode(rawSub);
				assert.strictEqual(
					Buffer.compare(rawSub, Buffer.from(bareEncode(decodedSub))),
					0,
					`SUBSCRIPTION_REQUEST bytes drifted for ${String(key)}`
				);
				subSocket.close(1000);
			}
		} finally {
			await dbisDB.remove([Symbol.for('copyCursor'), peerNodeId]);
		}
	});
});
