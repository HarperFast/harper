import assert from 'node:assert';
import { EventEmitter } from 'node:events';
import { createRequire } from 'node:module';
import { mock } from 'node:test';
import { decode, encode } from 'msgpackr';
import { NodeReplicationConnection, replicateOverWS } from '#src/pro/replication/replicationConnection';
import { buildLocalCapabilities } from '#src/pro/replication/protocolCapabilities';
import { componentStatusRegistry } from '#src/components/status/registry';
import { initLogBridge } from '#src/components/status/logBridge';
import { COMPONENT_STATUS_LEVELS } from '#src/components/status/types';

const subscriptionManager = createRequire(import.meta.url)('#src/pro/replication/subscriptionManager');

const PEER = 'peer.example.com';
const DATABASE = 'dropped_while_refused';
const KEY = `replication.connection.${PEER}/${DATABASE}`;
const NODE_NAME = 140;
const DELAY_CLOSE_TIME = 60_000;
const NO_SUBSCRIPTIONS = 'Connection has no subscriptions and is no longer used';

class Socket extends EventEmitter {
	readyState = 1;
	closes = [];
	_socket = { bytesRead: 0, bytesWritten: 0, setMaxListeners() {} };
	send(data) {
		if (data[0] > 127) decode(data);
	}
	close(code, reason) {
		this.closes.push({ code, reason });
		if (this.readyState === 3) return;
		this.readyState = 3;
		this.emit('close', code, Buffer.from(reason ?? ''));
	}
	terminate() {
		this.close(1006);
	}
	ping() {}
	pause() {}
	resume() {}
}

async function turns(count) {
	for (let i = 0; i < count; i++) await new Promise((resolve) => setImmediate(resolve));
}

describe('the deliberate empty-subscription close of a refused link', () => {
	let originalDisconnectedFromNode;
	let originalConnectedToNode;
	beforeEach(() => {
		componentStatusRegistry.reset();
		initLogBridge();
		originalDisconnectedFromNode = subscriptionManager.disconnectedFromNode;
		originalConnectedToNode = subscriptionManager.connectedToNode;
		subscriptionManager.disconnectedFromNode = () => {};
		subscriptionManager.connectedToNode = () => {};
		mock.timers.enable({ apis: ['setTimeout'] });
	});
	afterEach(() => {
		mock.timers.reset();
		subscriptionManager.disconnectedFromNode = originalDisconnectedFromNode;
		subscriptionManager.connectedToNode = originalConnectedToNode;
		componentStatusRegistry.reset();
	});

	it('clears the refusal and resolves its status entry when the database is gone', async () => {
		const connection = new NodeReplicationConnection(`wss://${PEER}`, undefined, DATABASE, PEER);
		connection.nodeSubscriptions = [];
		connection.connect = () => {};
		connection.noteAuthRejection(1008, 'Unauthorized');
		connection.authRejection.reported = true;
		componentStatusRegistry.setStatus(KEY, COMPONENT_STATUS_LEVELS.ERROR, 'refused');
		const socket = new Socket();
		connection.socket = socket;

		replicateOverWS(socket, { connection }, { name: PEER, replicates: true });
		socket.emit('message', encode([NODE_NAME, PEER, DATABASE, [], buildLocalCapabilities(90_000, false, true)]));
		await turns(50);
		// pings keep the receive watchdog quiet without counting as messages, which would postpone the close
		for (let elapsed = 0; elapsed <= DELAY_CLOSE_TIME; elapsed += 5_000) {
			socket.emit('ping');
			mock.timers.tick(5_000);
			await turns(3);
		}

		assert.ok(
			socket.closes.some((close) => close.code === 1008 && close.reason === NO_SUBSCRIPTIONS),
			`the deliberate close ran: ${JSON.stringify(socket.closes)}`
		);
		assert.strictEqual(connection.intentionallyUnsubscribed, true);
		assert.strictEqual(connection.authRejection, undefined);
		await turns(3);
		assert.strictEqual(componentStatusRegistry.getStatus(KEY).status, COMPONENT_STATUS_LEVELS.HEALTHY);
	});
});
