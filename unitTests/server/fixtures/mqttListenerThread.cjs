/**
 * Starts the MQTT TCP listener on the calling thread, over a table that is the one topic space of the test. Required
 * from a test it returns `startListener`; run as a worker thread it starts a listener when asked and posts its port,
 * so a test can connect a client to the thread of its choice by port.
 */
const net = require('node:net');
const { EventEmitter } = require('node:events');
const { isMainThread, parentPort } = require('node:worker_threads');
const { setupTestDBPath } = require('../../testUtils.js');
const { table } = require('#src/resources/databases');
const Resources = require('#src/resources/Resources');
const { handleApplication, bypassAuth } = require('#src/server/mqtt');
require('#src/server/serverHelpers/serverUtilities');

/**
 * With `gated`, a publish whose data names a `gate` is held open, its transaction uncommitted, until `release(gate)`.
 */
async function startListener({ database, table: tableName, gated = false }) {
	setupTestDBPath();
	if (!Resources.resources) Resources.resetResources();
	const restoreAuth = bypassAuth();
	const Topic = table({
		table: tableName,
		database,
		audit: true,
		attributes: [{ name: 'id', isPrimaryKey: true }, { name: 'seq' }],
	});
	const gates = new Map();
	const gateFor = (name) => {
		let gate = gates.get(name);
		if (!gate) {
			gate = {};
			gate.opened = new Promise((resolve) => (gate.open = resolve));
			gates.set(name, gate);
		}
		return gate;
	};
	class GatedTopic extends Topic {
		async publish(...args) {
			const held = args.find((argument) => argument?.gate !== undefined);
			if (held) await gateFor(held.gate).opened;
			return super.publish(...args);
		}
	}
	Resources.resources.set(tableName, gated ? GatedTopic : Topic, { mqtt: true });
	let listener;
	const mqtt = { sessions: new Set(), events: new EventEmitter() };
	handleApplication({
		options: { getAll: () => ({ network: { port: 1 } }) },
		server: { ws: () => [], socket: (fn) => ((listener = fn), {}), mqtt },
	});
	const sockets = new Set();
	const server = net.createServer({ noDelay: true }, (socket) => {
		sockets.add(socket);
		socket.on('close', () => sockets.delete(socket));
		listener(socket);
	});
	await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
	return {
		port: server.address().port,
		sessions: mqtt.sessions,
		release: (gate) => gateFor(gate).open(),
		close() {
			restoreAuth();
			for (const socket of sockets) socket.destroy();
			server.close();
		},
	};
}

if (isMainThread) module.exports = { startListener };
else {
	let started;
	parentPort.on('message', async (message) => {
		try {
			if (message.start) {
				started = await startListener(message.start);
				parentPort.postMessage({ port: started.port });
			} else if (message.stop) {
				started?.close();
				parentPort.postMessage({ stopped: true });
			}
		} catch (error) {
			parentPort.postMessage({ error: error.stack ?? String(error) });
		}
	});
}
