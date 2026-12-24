import assert from 'node:assert';
import { EventEmitter } from 'node:events';
import { decode, encode } from 'msgpackr';
// recordLockTransport first, as every production load order does: it installs recordLockRpc's
// ownership readers at module scope.
import '#src/pro/replication/recordLockTransport';
import { executeDelegate, executeRecall } from '#src/pro/replication/recordLockRpc';
import { OPERATION_REQUEST, replicateOverWS } from '#src/pro/replication/replicationConnection';
import { buildLocalCapabilities } from '#src/pro/replication/protocolCapabilities';
import '#src/server/serverHelpers/serverUtilities';
import { server } from '#src/server/Server';
import { localPrincipal } from '#src/security/user';

const OPERATION_RESPONSE = 137;
const NODE_NAME = 140;
const OPEN = 1;
const CLOSING = 2;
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
	socket.emit('message', encode([OPERATION_REQUEST, { operation, requestId }]));
	const answers = () =>
		socket.sent.filter(([command, answer]) => command === OPERATION_RESPONSE && answer?.requestId === requestId);
	for (const deadline = Date.now() + 5_000; !answers().length && Date.now() < deadline;)
		await new Promise((resolve) => setTimeout(resolve, 2));
	assert.strictEqual(answers().length, 1, `one answer to ${operation}`);
	return answers()[0][1];
}

function refusedAsNonNode(answer) {
	return answer.statusCode === 403 && /cluster nodes only/.test(answer.error);
}

describe('operations from a peer whose node row arrived after it connected', function () {
	this.timeout(10_000);
	let previousNodes;
	let sockets;

	before(() => {
		// recordLockRpc registers these at module scope, which does nothing when an earlier test file
		// loaded it before serverUtilities installed registerOperation
		server.registerOperation({ name: 'record_lock_delegate', execute: executeDelegate, httpMethod: 'POST' });
		server.registerOperation({ name: 'record_lock_recall', execute: executeRecall, httpMethod: 'POST' });
		previousNodes = server.nodes;
	});
	after(() => {
		server.nodes = previousNodes;
	});
	beforeEach(() => {
		server.nodes = [{ name: PEER }, { name: OTHER_PEER }];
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
		const socket = open(localPrincipal(), () => {
			lookups++;
			return row;
		});
		for (const operation of ['record_lock_delegate', 'record_lock_recall']) {
			const answer = await answerTo(socket, operation);
			assert.ok(refusedAsNonNode(answer), `${operation} before the row: ${JSON.stringify(answer)}`);
		}
		const lookupsBeforeRow = lookups;

		row = { name: PEER, replicates: true };
		for (const operation of ['record_lock_delegate', 'record_lock_recall']) {
			const answer = await answerTo(socket, operation);
			assert.ok(!refusedAsNonNode(answer), `${operation} after the row: ${JSON.stringify(answer)}`);
			assert.strictEqual(answer.statusCode, 400);
			assert.match(answer.error, /database and table are required/);
		}
		assert.strictEqual(lookupsBeforeRow, 2);
		assert.strictEqual(lookups, 4, 'each operation identifies the peer');
	});

	it('stops serving the peer as the node once its row is gone, and refuses it where the upgrade would', async () => {
		let identified = { name: PEER, replicates: true };
		const socket = open(localPrincipal(), async () => identified);
		assert.ok(!refusedAsNonNode(await answerTo(socket, 'record_lock_delegate')));

		identified = undefined;
		assert.ok(refusedAsNonNode(await answerTo(socket, 'record_lock_delegate')));

		identified = false;
		const answer = await answerTo(socket, 'record_lock_delegate');
		assert.strictEqual(answer.statusCode, 403);
		assert.match(answer.error, /certificate is refused/);
		assert.strictEqual(socket.readyState, OPEN);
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
				dispatched.push({
					operation: data.operation,
					tag: data.tag,
					user: context.user,
					replicatedFrom: context.replicatedFrom,
				});
				return realOperation.call(server, data, context, false);
			};
		});
		afterEach(() => {
			server.operation = realOperation;
		});

		it('runs every operation on the socket as the identified node', async () => {
			const socket = open(localPrincipal(), async () => ({ name: PEER, replicates: true }));
			await answerTo(socket, 'record_lock_delegate');
			await answerTo(socket, 'not_a_registered_operation');
			assert.deepStrictEqual(
				dispatched.map(({ operation, user }) => [operation, user?.name]),
				[
					['record_lock_delegate', PEER],
					['not_a_registered_operation', PEER],
				]
			);
		});

		it('shares one pending lookup, and starts another once it outlasts its bound', async () => {
			const lookups = [];
			const socket = open(localPrincipal(), () => new Promise((resolve) => lookups.push(resolve)));
			const stalled = [answerTo(socket, 'record_lock_delegate'), answerTo(socket, 'record_lock_recall')];
			for (let turn = 0; turn < 20 && !lookups.length; turn++) await new Promise((resolve) => setImmediate(resolve));
			assert.strictEqual(lookups.length, 1);
			for (const answer of await Promise.all(stalled))
				assert.strictEqual(answer.statusCode, 503, JSON.stringify(answer));

			const next = answerTo(socket, 'record_lock_delegate');
			for (let turn = 0; turn < 20 && lookups.length < 2; turn++) await new Promise((resolve) => setImmediate(resolve));
			assert.strictEqual(lookups.length, 2);
			lookups[1]({ name: PEER, replicates: true });
			assert.ok(!refusedAsNonNode(await next));
			lookups[0]({ name: PEER, replicates: true });
			assert.deepStrictEqual(
				dispatched.map(({ operation, user }) => [operation, user?.name]),
				[['record_lock_delegate', PEER]]
			);
		});

		it("names the identified node, not the label the peer announced, as a dropped table's origin", async () => {
			const node = { name: PEER, replicates: true, url: 'wss://peer-c-host:9933' };
			server.nodes = [node, { name: OTHER_PEER }];
			const socket = open(localPrincipal(), () => node);
			socket.emit(
				'message',
				encode([NODE_NAME, 'peer-c-host', undefined, [], buildLocalCapabilities(90_000, false, true)])
			);
			await answerTo(socket, 'drop_table');
			assert.deepStrictEqual(
				dispatched.map(({ operation, user, replicatedFrom }) => [operation, user?.name, replicatedFrom]),
				[['drop_table', PEER, PEER]]
			);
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

		it('does not look up or run a request that arrives on a closing socket', async () => {
			let lookups = 0;
			const late = open(localPrincipal(), () => {
				lookups++;
				return { name: PEER, replicates: true };
			});
			const node = open({ name: PEER, replicates: true });
			for (const socket of [late, node]) {
				await answerTo(socket, 'record_lock_delegate');
				socket.readyState = CLOSING;
				socket.emit('message', encode([OPERATION_REQUEST, { operation: 'record_lock_delegate', requestId: 0 }]));
			}
			for (let turn = 0; turn < 20; turn++) await new Promise((resolve) => setImmediate(resolve));
			assert.strictEqual(dispatched.length, 2);
			assert.strictEqual(lookups, 1);
		});

		it('answers a retryable error once the operations waiting on a lookup reach the receive queue frame limit', async () => {
			let resolveLookup;
			const socket = open(localPrincipal(), () => new Promise((resolve) => (resolveLookup = resolve)));
			const limit = (32 * 1024 * 1024) / 65536;
			for (let requestId = 1; requestId <= limit + 1; requestId++)
				socket.emit('message', encode([OPERATION_REQUEST, { operation: 'record_lock_delegate', requestId }]));
			const answer = (requestId) =>
				socket.sent.find(([command, answer]) => command === OPERATION_RESPONSE && answer?.requestId === requestId)?.[1];
			for (let turn = 0; turn < 2000 && !answer(limit + 1); turn++)
				await new Promise((resolve) => setImmediate(resolve));
			assert.strictEqual(answer(limit + 1)?.statusCode, 503);
			assert.strictEqual(answer(limit), undefined);
			resolveLookup({ name: PEER, replicates: true });
			for (let turn = 0; turn < 2000 && dispatched.length < limit; turn++)
				await new Promise((resolve) => setImmediate(resolve));
			assert.strictEqual(dispatched.length, limit);
		});

		it('answers a retryable error once the bodies waiting on a lookup reach the receive budget', async () => {
			const lookups = [];
			const socket = open(localPrincipal(), () => new Promise((resolve) => lookups.push(resolve)));
			const large = (requestId) =>
				encode([
					OPERATION_REQUEST,
					{ operation: 'record_lock_delegate', requestId, tag: requestId, padding: 'x'.repeat(20_000_000) },
				]);
			socket.emit('message', large(1));
			socket.emit('message', large(2));
			const refused = () =>
				socket.sent.find(([command, answer]) => command === OPERATION_RESPONSE && answer?.requestId === 2);
			for (let turn = 0; turn < 200 && !refused(); turn++) await new Promise((resolve) => setImmediate(resolve));
			assert.strictEqual(refused()?.[1].statusCode, 503, JSON.stringify(refused()?.[1].error));
			lookups[0]({ name: PEER, replicates: true });
			assert.ok(!refusedAsNonNode(await answerTo(socket, 'record_lock_delegate')));
			assert.deepStrictEqual(
				dispatched.map(({ tag }) => tag),
				[1, undefined]
			);
		});

		for (const [state, leave] of [
			['closing', (socket) => (socket.readyState = CLOSING)],
			['closed', (socket) => socket.close(1000)],
		]) {
			it(`drops a request whose socket is ${state} once its peer is identified`, async () => {
				let resolveLookup;
				const socket = open(localPrincipal(), () => new Promise((resolve) => (resolveLookup = resolve)));
				socket.emit('message', encode([OPERATION_REQUEST, { operation: 'record_lock_delegate', requestId: 0 }]));
				for (let turn = 0; turn < 20 && !resolveLookup; turn++) await new Promise((resolve) => setImmediate(resolve));
				leave(socket);
				resolveLookup({ name: PEER, replicates: true });
				for (let turn = 0; turn < 20; turn++) await new Promise((resolve) => setImmediate(resolve));
				assert.strictEqual(dispatched.length, 0);
			});
		}
	});

	it('answers a retryable error, and keeps the socket, when the lookup itself fails', async () => {
		const socket = open(localPrincipal(), async () => {
			throw new Error('hdb_nodes unreadable');
		});
		const answer = await answerTo(socket, 'record_lock_delegate');
		assert.strictEqual(answer.statusCode, 503, JSON.stringify(answer));
		assert.strictEqual(socket.readyState, OPEN);
	});
});
