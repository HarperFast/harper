/**
 * A session that excludes its sender (the region grid's origin fallback lists the origin and excludes every other
 * managed node, the region-mate it is open to included) carries no base copy: copy rows go out under the sender's own
 * entry, so a copy there would be empty and its end would stand as the follower's position past every row of the
 * listed log it lacks. The sender closes instead.
 */
import assert from 'node:assert';
import { EventEmitter } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { decode, encode } from 'msgpackr';
import { table } from '#src/resources/databases';
import { server } from '#src/server/Server';
import { buildLocalCapabilities } from '#src/pro/replication/protocolCapabilities';
import { copyBoundScope, databaseSubscriptions, replicateOverWS } from '#src/pro/replication/replicationConnection';
import { setReplicator } from '#src/pro/replication/replicator';

const SUBSCRIPTION_REQUEST = 129;
const NODE_NAME = 140;
const COPY_START = 148;
const REFUSAL = 'A link excluding its sender takes no base copy';

class Socket extends EventEmitter {
	readyState = 1;
	sent = [];
	closedWith;
	_socket = Object.assign(new EventEmitter(), { bytesRead: 0, bytesWritten: 0, writableNeedDrain: false });
	send(data) {
		this.sent.push(data[0] > 127 ? decode(Buffer.from(data)) : Buffer.from(data));
	}
	close(code = 1000, reason = '') {
		if (this.readyState === 3) return;
		this.readyState = 3;
		this.closedWith = { code, reason: String(reason) };
		this.emit('close', code, Buffer.from(String(reason)));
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

describe('a session that excludes its sender', function () {
	this.timeout(20_000);
	const database = 'listedSessionNoCopy';
	const sockets = [];
	before(async () => {
		const Records = table({
			database,
			table: 'Records',
			audit: true,
			attributes: [{ name: 'id', isPrimaryKey: true }],
		});
		setReplicator(database, Records, {});
		await until(() => databaseSubscriptions.get(database)?.auditStore, 'database subscription');
		await Records.put('first', { id: 'first' });
	});
	afterEach(() => {
		for (const socket of sockets.splice(0)) socket.close();
	});

	async function subscribe(listed, startTime, excluded = ['listed-peer', server.hostname]) {
		const socket = new Socket();
		sockets.push(socket);
		replicateOverWS(socket, {}, { name: 'listed-peer', replicates: true });
		socket.emit(
			'message',
			encode([NODE_NAME, 'listed-peer', database, [], buildLocalCapabilities(90_000, false, true)])
		);
		await until(() => socket.sent.some((frame) => frame[0] === NODE_NAME), 'handshake');
		socket.emit(
			'message',
			encode([
				SUBSCRIPTION_REQUEST,
				[{ name: listed, startTime, tables: ['Records'], replicateByDefault: false }],
				excluded,
				undefined,
			])
		);
		return socket;
	}
	const copyStarted = (socket) => socket.sent.some((frame) => frame[0] === COPY_START);

	it('closes on a requested copy instead of sending an empty one', async () => {
		const socket = await subscribe('listed-origin', 0);
		await until(() => socket.closedWith, 'the session closes');
		assert.strictEqual(socket.closedWith.reason, REFUSAL);
		assert.strictEqual(copyStarted(socket), false, 'no base copy');
	});

	it('closes where the sender would force a copy', async () => {
		// a start this node holds no log for: replaying from it would skip what a copy would have carried
		const socket = await subscribe('listed-origin', 2);
		await until(() => socket.closedWith || copyStarted(socket), 'the session decides');
		assert.strictEqual(copyStarted(socket), false, 'no base copy');
		assert.strictEqual(socket.closedWith?.reason, REFUSAL);
	});

	it('still copies when the session lists the sender', async () => {
		const socket = await subscribe(server.hostname, 0, ['listed-peer']);
		await until(() => copyStarted(socket), 'a base copy starts');
		assert.notStrictEqual(socket.closedWith?.reason, REFUSAL);
	});

	it('still copies when it lists another node but does not exclude the sender, whose rows the copy then carries', async () => {
		const socket = await subscribe('listed-origin', 0, ['listed-peer']);
		await until(() => copyStarted(socket), 'a base copy starts');
		assert.notStrictEqual(socket.closedWith?.reason, REFUSAL);
	});
});

describe('copyBoundScope', () => {
	it('covers every relayed log of a session with exclusions', () => {
		assert.deepEqual(copyBoundScope(['peer'], ['origin'], 'self'), { aggregate: true });
		assert.deepEqual(copyBoundScope([], ['self'], 'self'), { aggregate: true });
	});

	it("covers the one listed log of a request without an exclusion vector when it is another node's", () => {
		// an older receiver's failover: the session replays that log alone, which this node may hold partly by copy
		assert.deepEqual(copyBoundScope(undefined, ['origin'], 'self'), { log: 'origin' });
	});

	it('takes the last listed log, which such a request replays', () => {
		assert.deepEqual(copyBoundScope(undefined, ['self', 'origin'], 'self'), { log: 'origin' });
		assert.strictEqual(copyBoundScope(undefined, ['origin', 'self'], 'self'), undefined);
	});

	it("covers nothing when such a request replays only this node's own log", () => {
		// a sharded session is restricted to it
		assert.strictEqual(copyBoundScope(undefined, ['self'], 'self'), undefined);
		assert.strictEqual(copyBoundScope(undefined, [], 'self'), undefined);
	});
});
