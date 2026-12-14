/**
 * The sender side of harper-pro#659's supersede race: a superseding subscription's replay must send a live
 * blob again even while the old send of it is still in flight, or the receiver may release its copy and the
 * replayed record waits blobTimeout. Drives `replicateOverWS` as the sender over a fake socket; GET_RECORD
 * stands in for the replay because it re-encodes a blob-bearing row and starts a live (`file:`) send.
 */
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { decode, encode } from 'msgpackr';
import { setHdbBasePath } from '#src/utility/environment/environmentManager';
import { loadGQLSchema } from '#src/resources/graphql';
import { databases } from '#src/resources/databases';
import { buildLocalCapabilities } from '#src/pro/replication/protocolCapabilities';
import { replicateOverWS } from '#src/pro/replication/replicationConnection';

const SUBSCRIPTION_REQUEST = 129;
const GET_RECORD = 133;
const GET_RECORD_RESPONSE = 134;
const NODE_NAME = 140;
const BLOB_CHUNK = 146;
const DATABASE = 'blob_resend_supersede';
const PAYLOAD = 'resent bytes '.repeat(1024);

class BackpressuredSocket extends EventEmitter {
	readyState = 1;
	sent = [];
	closes = [];
	// held in back-pressure so a blob send stays in flight (holding its claim) until the test emits 'drain'
	_socket = Object.assign(new EventEmitter(), { bytesRead: 0, bytesWritten: 0, writableNeedDrain: true });
	send(data) {
		this.sent.push(data[0] > 127 ? decode(Buffer.from(data)) : { recordFrame: data.length });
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
	const end = Date.now() + 5000;
	while (!predicate()) {
		assert.ok(Date.now() < end, `timed out waiting for ${what}`);
		await new Promise((resolve) => setTimeout(resolve, 10));
	}
}
const turns = async (count = 30) => {
	for (let turn = 0; turn < count; turn++) await new Promise((resolve) => setImmediate(resolve));
};

describe('a superseding subscription resends a live blob still in flight (harper-pro#659)', function () {
	this.timeout(20_000);
	let Rows, socket;

	before(async () => {
		setHdbBasePath(process.env.STORAGE_PATH);
		await loadGQLSchema(`type ResendRows @table(database: "${DATABASE}") { id: ID @primaryKey payload: Blob }`);
		Rows = databases[DATABASE].ResendRows;
		await Rows.put({ id: 'row', payload: PAYLOAD });
	});
	afterEach(() => socket?.close());

	async function connect(capabilities) {
		socket = new BackpressuredSocket();
		replicateOverWS(socket, {}, { name: 'resend-peer', replicates: true });
		socket.emit('message', encode([NODE_NAME, 'resend-peer', DATABASE, [], capabilities]));
		await until(() => socket.sent.some((frame) => frame[0] === NODE_NAME) || socket.closes.length, 'the handshake');
		assert.deepEqual(socket.closes, []);
	}
	let requestId = 0;
	async function requestRow() {
		const id = ++requestId;
		socket.emit('message', encode([GET_RECORD, id, Rows.tableId, 'row', Rows.tableName]));
		await until(
			() => socket.sent.some((frame) => frame[0] === GET_RECORD_RESPONSE && frame[1] === id),
			`GET_RECORD ${id}`
		);
		await turns();
	}
	const finishedSends = () => socket.sent.filter((frame) => frame[0] === BLOB_CHUNK && frame[1]?.finished).length;
	async function releaseBackpressure() {
		socket._socket.writableNeedDrain = false;
		socket._socket.emit('drain');
		await turns(60);
	}
	// One more send of the same file queues behind any send still pending for it, so once this one finishes
	// every earlier send has been counted; returns the total, this one included.
	async function sendsOnceSettled(expectedBefore) {
		await until(() => finishedSends() >= expectedBefore, 'the earlier sends to finish');
		await requestRow();
		await until(() => finishedSends() >= expectedBefore + 1, 'the settling send to finish');
		await new Promise((resolve) => setTimeout(resolve, 200));
		return finishedSends();
	}

	it('does not send a blob twice within one subscription', async () => {
		await connect(buildLocalCapabilities(90_000, false, true));
		await requestRow();
		await requestRow();
		await releaseBackpressure();
		assert.equal(await sendsOnceSettled(1), 2, 'the second request in the subscription sent nothing');
	});

	it('resends it after a new subscription request from a peer that takes resends', async () => {
		await connect(buildLocalCapabilities(90_000, false, true));
		await requestRow();
		socket.emit('message', encode([SUBSCRIPTION_REQUEST, [], []]));
		await turns();
		await requestRow();
		await releaseBackpressure();
		assert.equal(await sendsOnceSettled(2), 3, 'the request after the new subscription sent the blob again');
		assert.deepEqual(socket.closes, []);
	});

	it('does not resend to a peer without the blobResend capability', async () => {
		await connect({ ...buildLocalCapabilities(90_000, false, true), blobResend: 0 });
		await requestRow();
		socket.emit('message', encode([SUBSCRIPTION_REQUEST, [], []]));
		await turns();
		await requestRow();
		await releaseBackpressure();
		assert.equal(await sendsOnceSettled(1), 2, 'no resend to a peer without blobResend');
	});
});
