/**
 * The origin of a replicated operation settles every peer's result — with the answer, an error, the
 * connection closing, or a deadline — and reports at warn when it is not an answer. The socket and the
 * replication session are fakes, so each case drives exactly the event under test.
 */
import assert from 'node:assert';
import { expect } from 'chai';
import sinon from 'sinon';
import { EventEmitter } from 'node:events';
import { createRequire } from 'node:module';
import { replicateOperation, sendOperationToNode } from '#src/pro/replication/replicator';
import { server } from '#src/server/Server';
import { ServerError } from '#src/utility/errors/hdbError';

const require = createRequire(import.meta.url);
const replicationConnection = require('#src/pro/replication/replicationConnection');
const logger = require('#js/utility/logging/harper_logger');

const PEER = { name: 'peer-a', url: 'wss://peer-a.example.com:9933' };

class FakeSocket extends EventEmitter {
	closeCalls = 0;
	close() {
		this.closeCalls++;
	}
}

/** `sendOperationToNode` registers its listeners after connecting, so wait for them before opening. */
async function open(socket) {
	while (!socket.listenerCount('open')) await new Promise((resolve) => setImmediate(resolve));
	socket.emit('open');
}

async function rejection(promise) {
	try {
		await promise;
	} catch (error) {
		return error;
	}
	throw new Error('expected a rejection');
}

const unanswered = () => new Promise(() => {});

// Not the default sandbox: restoring that one replays other files' stale fakes, such as a spy on a fake
// setTimeout, and leaves a dead clock installed for every file after this one.
const sandbox = sinon.createSandbox();

// Mocha runs these without a timeout; a guard that regresses must fail here, not hang the run.
const CASE_TIMEOUT_MS = 5_000;

describe('sendOperationToNode', function () {
	this.timeout(CASE_TIMEOUT_MS);
	let socket;
	let session;

	beforeEach(() => {
		socket = new FakeSocket();
		session = { sendOperation: sandbox.stub() };
		sandbox.stub(replicationConnection, 'createWebSocket').resolves(socket);
		sandbox.stub(replicationConnection, 'replicateOverWS').returns(session);
	});

	afterEach(() => {
		sandbox.restore();
	});

	it("resolves with the peer's answer and closes the connection", async () => {
		session.sendOperation.resolves({ message: 'Successfully deployed: app' });
		const answer = sendOperationToNode(PEER, { operation: 'deploy_component', project: 'app' });
		await open(socket);
		expect(await answer).to.deep.equal({ message: 'Successfully deployed: app' });
		expect(socket.closeCalls).to.equal(1);
	});

	it('rejects when the connection closes before the peer answers', async () => {
		session.sendOperation.returns(unanswered());
		const answer = sendOperationToNode(PEER, { operation: 'deploy_component', project: 'app' });
		await open(socket);
		socket.emit('close', 1006, Buffer.alloc(0));
		const error = await rejection(answer);
		expect(error.message).to.match(/closed \(1006\) before deploy_component was answered/);
	});

	it('keeps an answer read in the same turn as the connection closing', async () => {
		let deliver;
		session.sendOperation.returns(new Promise((resolve) => (deliver = resolve)));
		const answer = sendOperationToNode(PEER, { operation: 'deploy_component', project: 'app' });
		await open(socket);
		deliver({ message: 'Successfully deployed: app' });
		socket.emit('close', 1000, Buffer.alloc(0));
		expect(await answer).to.deep.equal({ message: 'Successfully deployed: app' });
	});

	it('rejects when the connection closes before it opens', async () => {
		const answer = sendOperationToNode(PEER, { operation: 'deploy_component', project: 'app' });
		while (!socket.listenerCount('close')) await new Promise((resolve) => setImmediate(resolve));
		socket.emit('close', 1006, Buffer.alloc(0));
		const error = await rejection(answer);
		expect(error.message).to.match(/closed \(1006\) before deploy_component was answered/);
		expect(session.sendOperation.called).to.equal(false);
	});

	it('rejects when the peer does not answer within timeoutMs, and closes the connection', async () => {
		session.sendOperation.returns(unanswered());
		const answer = sendOperationToNode(PEER, { operation: 'deploy_component', project: 'app' }, { timeoutMs: 20 });
		await open(socket);
		const error = await rejection(answer);
		expect(error.message).to.match(/deploy_component to wss:\/\/peer-a\.example\.com:9933 did not answer within 20ms/);
		expect(socket.closeCalls).to.equal(1);
	});

	it('bounds dialing and closes a socket that arrives after the deadline', async () => {
		let connect;
		replicationConnection.createWebSocket.returns(
			new Promise((resolve) => {
				connect = resolve;
			})
		);
		const result = rejection(sendOperationToNode(PEER, { operation: 'recovery' }, { timeoutMs: 20 }));
		expect((await result).message).to.match(/did not answer within 20ms/);
		connect(socket);
		await new Promise((resolve) => setImmediate(resolve));
		expect(socket.closeCalls).to.equal(1);
		expect(replicationConnection.replicateOverWS.called).to.equal(false);
		expect(session.sendOperation.called).to.equal(false);
	});

	it('settles a failed dial without opening a replication session', async () => {
		replicationConnection.createWebSocket.rejects(new Error('dial failed'));
		expect(
			(await rejection(sendOperationToNode(PEER, { operation: 'recovery' }, { timeoutMs: 500 }))).message
		).to.equal('dial failed');
		expect(replicationConnection.replicateOverWS.called).to.equal(false);
	});

	// Node fires a timer at once when its delay exceeds 2^31-1ms.
	it('holds a deadline beyond the timer range instead of firing it at once', async () => {
		let deliver;
		session.sendOperation.returns(new Promise((resolve) => (deliver = resolve)));
		const answer = sendOperationToNode(PEER, { operation: 'deploy_component', project: 'app' }, { timeoutMs: 2 ** 40 });
		await open(socket);
		await new Promise((resolve) => setTimeout(resolve, 20));
		deliver({ message: 'Successfully deployed: app' });
		expect(await answer).to.deep.equal({ message: 'Successfully deployed: app' });
	});

	it("never forwards the sender's hdb_user, and leaves the caller's operation untouched", async () => {
		session.sendOperation.resolves({});
		const operation = {
			operation: 'deploy_component',
			project: 'app',
			hdb_user: { username: 'admin', refresh_token: 'a-30-day-credential' },
		};
		const answer = sendOperationToNode(PEER, operation);
		await open(socket);
		await answer;
		const sent = session.sendOperation.firstCall.args[0];
		expect(sent).to.not.have.property('hdb_user');
		expect(sent).to.include({ operation: 'deploy_component', project: 'app' });
		expect(operation.hdb_user.username).to.equal('admin');
		expect(operation).to.not.have.property('requestId');
	});
});

describe('replicateOperation', function () {
	this.timeout(CASE_TIMEOUT_MS);
	let sockets;
	let session;
	let priorNodes;
	let dialFailure;

	beforeEach(() => {
		sockets = [];
		dialFailure = undefined;
		session = { sendOperation: sandbox.stub() };
		sandbox.stub(replicationConnection, 'createWebSocket').callsFake(async () => {
			if (dialFailure) throw dialFailure;
			const socket = new FakeSocket();
			sockets.push(socket);
			return socket;
		});
		sandbox.stub(replicationConnection, 'replicateOverWS').returns(session);
		sandbox.stub(logger, 'warn');
		priorNodes = server.nodes;
		server.nodes = [PEER];
	});

	afterEach(() => {
		server.nodes = priorNodes;
		sandbox.restore();
	});

	async function openAll() {
		while (sockets.length < server.nodes.length) await new Promise((resolve) => setImmediate(resolve));
		await Promise.all(sockets.map(open));
	}

	it('bounds each peer by timeoutMs and reports the peer that did not answer at warn', async () => {
		session.sendOperation.returns(unanswered());
		const onPeerResult = sandbox.stub();
		const response = replicateOperation(
			{ operation: 'deploy_component', project: 'app' },
			{ onPeerResult, timeoutMs: 20 }
		);
		await openAll();
		const { replicated } = await response;
		expect(replicated).to.have.length(1);
		expect(replicated[0]).to.include({ status: 'failed', node: 'peer-a' });
		expect(replicated[0].reason).to.match(/did not answer within 20ms/);
		assert.ok(!('statusCode' in replicated[0]));
		expect(onPeerResult.calledOnceWith(replicated[0])).to.equal(true);
		expect(replicationConnection.createWebSocket.firstCall.args[1].timeoutMs).to.equal(20);
		expect(logger.warn.calledOnce).to.equal(true);
		const warning = logger.warn.firstCall.args.join(' ');
		expect(warning)
			.to.include('deploy_component')
			.and.to.include('peer-a')
			.and.to.match(/did not answer within 20ms/);
	});

	it('reports a peer whose connection closed before it answered at warn', async () => {
		session.sendOperation.returns(unanswered());
		const response = replicateOperation({ operation: 'deploy_component', project: 'app' });
		await openAll();
		sockets[0].emit('close', 1006, Buffer.alloc(0));
		const { replicated } = await response;
		expect(replicated[0]).to.include({ status: 'failed', node: 'peer-a' });
		expect(replicated[0].reason).to.match(/closed \(1006\) before deploy_component was answered/);
		assert.ok(!('statusCode' in replicated[0]));
		expect(logger.warn.calledOnce).to.equal(true);
		expect(logger.warn.firstCall.args.join(' ')).to.include('peer-a');
	});

	it('reports no status for a peer it could not reach', async () => {
		dialFailure = Object.assign(new Error('connect ECONNREFUSED 10.0.0.2:9933'), { code: 'ECONNREFUSED' });
		const { replicated } = await replicateOperation({ operation: 'set_configuration', logging_level: 'warn' });
		assert.deepStrictEqual([replicated[0].status, replicated[0].node], ['failed', 'peer-a']);
		assert.ok(!('statusCode' in replicated[0]));
	});

	it('reports no status for a local failure that carries one', async () => {
		dialFailure = new ServerError('Certificates are not available yet', 503);
		const { replicated } = await replicateOperation({ operation: 'set_configuration', logging_level: 'warn' });
		assert.deepStrictEqual([replicated[0].status, replicated[0].node], ['failed', 'peer-a']);
		assert.ok(!('statusCode' in replicated[0]));
	});

	for (const [label, answer, statusCode] of [
		['a permission refusal', { error: 'ClientError: refused by the peer', statusCode: 403 }, 403],
		['a validation refusal', { error: 'ClientError: refused by the peer', statusCode: 400 }, 400],
		['a refusal from a peer that sends no status', { error: 'ClientError: refused by the peer' }, 400],
	]) {
		it(`reports the status of ${label}`, async () => {
			const refusal = replicationConnection.operationAnswerError(answer);
			session.sendOperation = () => Promise.reject(refusal);
			const response = replicateOperation({ operation: 'set_configuration', logging_level: 'warn' });
			await openAll();
			const { replicated } = await response;
			assert.deepStrictEqual(replicated[0], {
				status: 'failed',
				reason: 'Error: ClientError: refused by the peer',
				node: 'peer-a',
				statusCode,
			});
		});
	}

	it("reports only an integer error status from the peer's answer", async () => {
		for (const statusCode of [200, 399, 600, 409.5, '409', Number.NaN, null]) {
			sockets.length = 0;
			const answer = replicationConnection.operationAnswerError({ error: 'Error: odd', statusCode });
			session.sendOperation = () => Promise.reject(answer);
			const response = replicateOperation({ operation: 'set_configuration', logging_level: 'warn' });
			await openAll();
			const { replicated } = await response;
			assert.ok(!('statusCode' in replicated[0]), `statusCode ${String(statusCode)}`);
		}
	});

	it('sends no deadline when the caller gives none, and logs nothing for an answer', async () => {
		session.sendOperation.resolves({ message: 'done' });
		const response = replicateOperation({ operation: 'drop_component', project: 'app' });
		await openAll();
		const { replicated } = await response;
		expect(replicated[0]).to.include({ message: 'done', node: 'peer-a' });
		expect(replicationConnection.createWebSocket.firstCall.args[1]).to.not.have.property('timeoutMs');
		expect(logger.warn.called).to.equal(false);
	});
});
