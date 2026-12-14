/**
 * A peer that dials before its hdb_nodes row reaches this node is admitted, at upgrade, as whatever core
 * authentication falls back to: the local principal under `authorizeLocal`, or a retained credential. That
 * principal names no node, so every record-lock RPC the peer sent over the socket was refused 403 for the
 * socket's whole life. An operation on such a socket now identifies the peer again, as a reconnect would.
 * Driven through the real operation dispatch and record-lock operations.
 */
import assert from 'node:assert';
import { EventEmitter } from 'node:events';
import { decode, encode } from 'msgpackr';
// recordLockTransport first, as every production load order does: it installs recordLockRpc's
// ownership readers at module scope.
import '#src/pro/replication/recordLockTransport';
// Registers record_lock_delegate / record_lock_barrier.
import '#src/pro/replication/recordLockRpc';
import { OPERATION_REQUEST, replicateOverWS } from '#src/pro/replication/replicationConnection';
import { buildLocalCapabilities } from '#src/pro/replication/protocolCapabilities';
// Registers server.operation, which the receive path dispatches through.
import '#src/server/serverHelpers/serverUtilities';
import { server } from '#src/server/Server';
import { localPrincipal } from '#src/security/user';

const OPERATION_RESPONSE = 137;
const NODE_NAME = 140;
const OPEN = 1;
const CLOSED = 3;
const PEER = 'peer-c';
const OTHER_PEER = 'peer-d';

class FakeSocket extends EventEmitter {
	readyState = OPEN;
	sent = [];
	_socket = { bytesRead: 0, bytesWritten: 0, setMaxListeners() {} };
	send(data) {
		this.sent.push(decode(data));
	}
	close(code, reason) {
		if (this.readyState === CLOSED) return;
		this.readyState = CLOSED;
		this.emit('close', code, Buffer.from(reason ?? ''));
	}
	terminate() {
		this.close(1006);
	}
	ping() {}
	pause() {}
	resume() {}
}

let nextRequestId = 1;
async function answerTo(socket, operation) {
	const requestId = nextRequestId++;
	const before = socket.sent.length;
	socket.emit('message', encode([OPERATION_REQUEST, { operation, requestId }]));
	for (let turn = 0; turn < 200 && socket.sent.length === before; turn++) {
		await new Promise((resolve) => setImmediate(resolve));
	}
	const answers = socket.sent.slice(before).filter(([command]) => command === OPERATION_RESPONSE);
	assert.strictEqual(answers.length, 1, `one answer to ${operation}`);
	const [, answer] = answers[0];
	assert.strictEqual(answer.requestId, requestId);
	return answer;
}

/** The identity gate's refusal, as opposed to the next check a caller that passed it meets. */
function refusedAsNonNode(answer) {
	return answer.statusCode === 403 && /cluster nodes only/.test(answer.error);
}

describe('operations from a peer whose node row arrived after it connected', function () {
	this.timeout(10_000);
	let previousNodes;
	let sockets;

	before(() => {
		previousNodes = server.nodes;
		server.nodes = [{ name: PEER }, { name: OTHER_PEER }];
	});
	after(() => {
		server.nodes = previousNodes;
	});
	beforeEach(() => {
		sockets = [];
	});
	afterEach(() => {
		for (const socket of sockets) socket.close(1000);
	});

	function open(authorization, identifyPeer) {
		const socket = new FakeSocket();
		sockets.push(socket);
		// a server-side socket: its authorization settles after the connection opens
		replicateOverWS(socket, {}, Promise.resolve(authorization), undefined, identifyPeer);
		return socket;
	}

	it('refuses the local principal while the peer is unknown, then serves it as the node once its row is here', async () => {
		let row;
		let lookups = 0;
		const socket = open(localPrincipal(), async () => {
			lookups++;
			return row;
		});
		for (const operation of ['record_lock_delegate', 'record_lock_barrier']) {
			const answer = await answerTo(socket, operation);
			assert.ok(refusedAsNonNode(answer), `${operation} before the row: ${JSON.stringify(answer)}`);
		}
		const lookupsBeforeRow = lookups;

		row = { name: PEER, replicates: true };
		for (const operation of ['record_lock_delegate', 'record_lock_barrier']) {
			const answer = await answerTo(socket, operation);
			assert.ok(!refusedAsNonNode(answer), `${operation} after the row: ${JSON.stringify(answer)}`);
			assert.strictEqual(answer.statusCode, 400);
			assert.match(answer.error, /database and table are required/);
		}
		assert.strictEqual(lookupsBeforeRow, 2, 'an unidentified peer is looked up again on each operation');
		assert.strictEqual(lookups, 3, 'an identified peer is not looked up again');
	});

	it('keeps refusing a peer that never becomes a known node', async () => {
		const socket = open(localPrincipal(), async () => undefined);
		for (let attempt = 0; attempt < 3; attempt++)
			assert.ok(refusedAsNonNode(await answerTo(socket, 'record_lock_delegate')));
	});

	it('serves a socket that already has a node principal without looking the peer up', async () => {
		const socket = open({ name: PEER, replicates: true }, async () => {
			throw new Error('a node principal is never looked up again');
		});
		const answer = await answerTo(socket, 'record_lock_delegate');
		assert.ok(!refusedAsNonNode(answer), JSON.stringify(answer));
		assert.match(answer.error, /database and table are required/);
	});

	it('does not identify a peer as a node other than the one it announced', async () => {
		const socket = open(localPrincipal(), async () => ({ name: PEER, replicates: true }));
		socket.emit('message', encode([NODE_NAME, OTHER_PEER, undefined, [], buildLocalCapabilities(90_000, false, true)]));
		assert.ok(refusedAsNonNode(await answerTo(socket, 'record_lock_delegate')));

		const announcedPeer = open(localPrincipal(), async () => ({ name: PEER, replicates: true }));
		announcedPeer.emit(
			'message',
			encode([NODE_NAME, PEER, undefined, [], buildLocalCapabilities(90_000, false, true)])
		);
		const answer = await answerTo(announcedPeer, 'record_lock_delegate');
		assert.ok(!refusedAsNonNode(answer), JSON.stringify(answer));
	});

	describe('with the dispatch recorded', () => {
		let realOperation;
		let dispatched;
		beforeEach(() => {
			realOperation = server.operation;
			dispatched = [];
			server.operation = (data, context) => {
				dispatched.push({ operation: data.operation, user: context.user });
				return realOperation.call(server, data, context, false);
			};
		});
		afterEach(() => {
			server.operation = realOperation;
		});

		it('runs every operation on the socket as the identified node, looked up once', async () => {
			let lookups = 0;
			const socket = open(localPrincipal(), async () => {
				lookups++;
				return { name: PEER, replicates: true };
			});
			await answerTo(socket, 'record_lock_delegate');
			await answerTo(socket, 'not_a_registered_operation');
			assert.deepStrictEqual(
				dispatched.map(({ operation, user }) => [operation, user?.name]),
				[
					['record_lock_delegate', PEER],
					['not_a_registered_operation', PEER],
				]
			);
			assert.strictEqual(lookups, 1);
		});

		it('keeps processing frames while a lookup is pending', async () => {
			let resolveLookup;
			const socket = open(localPrincipal(), () => new Promise((resolve) => (resolveLookup = resolve)));
			socket.emit('message', encode([OPERATION_REQUEST, { operation: 'record_lock_delegate', requestId: 0 }]));
			socket.emit('message', encode([NODE_NAME, PEER, undefined, [], buildLocalCapabilities(90_000, false, true)]));
			for (let turn = 0; turn < 200 && !socket.sent.some(([command]) => command === NODE_NAME); turn++)
				await new Promise((resolve) => setImmediate(resolve));
			assert.ok(
				socket.sent.some(([command]) => command === NODE_NAME),
				'the NODE_NAME after the operation is answered'
			);
			assert.strictEqual(dispatched.length, 0);
			resolveLookup({ name: PEER, replicates: true });
			for (let turn = 0; turn < 200 && !dispatched.length; turn++)
				await new Promise((resolve) => setImmediate(resolve));
			assert.deepStrictEqual(
				dispatched.map(({ operation, user }) => [operation, user?.name]),
				[['record_lock_delegate', PEER]]
			);
		});

		it('drops a request whose socket closed while its peer was being identified', async () => {
			let resolveLookup;
			const socket = open(localPrincipal(), () => new Promise((resolve) => (resolveLookup = resolve)));
			socket.emit('message', encode([OPERATION_REQUEST, { operation: 'record_lock_delegate', requestId: 0 }]));
			for (let turn = 0; turn < 20 && !resolveLookup; turn++) await new Promise((resolve) => setImmediate(resolve));
			socket.close(1000);
			resolveLookup({ name: PEER, replicates: true });
			for (let turn = 0; turn < 20; turn++) await new Promise((resolve) => setImmediate(resolve));
			assert.strictEqual(dispatched.length, 0);
		});
	});

	it('answers the operation with an error, and keeps the socket, when the lookup itself fails', async () => {
		const socket = open(localPrincipal(), async () => {
			throw new Error('hdb_nodes unreadable');
		});
		const answer = await answerTo(socket, 'record_lock_delegate');
		assert.ok(refusedAsNonNode(answer), JSON.stringify(answer));
		assert.strictEqual(socket.readyState, OPEN);
	});
});
