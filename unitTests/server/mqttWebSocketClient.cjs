const { EventEmitter } = require('node:events');
const mqttPacket = require('mqtt-packet');
const { handleApplication } = require('#src/server/mqtt');
const { waitFor } = require('../waitFor');

const v5 = { protocolVersion: 5 };
const ofCommand = (socket, cmd) => socket.packets.filter((packet) => packet.cmd === cmd);
const payloads = (socket) => ofCommand(socket, 'publish').map((packet) => JSON.parse(packet.payload.toString()));
const send = (socket, packet) => socket.handlers.message(mqttPacket.generate(packet, v5));

/** WebSocket clients of `server/mqtt.ts`; closing a socket reaches its close handler, as a real socket does. */
function mqttListener(defaultUser) {
	let listener;
	const server = {
		ws: (fn) => ((listener = fn), []),
		socket: () => ({}),
		mqtt: { sessions: new Set(), events: new EventEmitter() },
	};
	handleApplication({ options: { getAll: () => ({ webSocket: {} }) }, server });
	const connect = async (clientId, clean, user = defaultUser) => {
		const parser = mqttPacket.parser(v5);
		const socket = { packets: [], handlers: {}, closed: false, _socket: { remoteAddress: '127.0.0.1' } };
		parser.on('packet', (packet) => socket.packets.push(packet));
		const close = () => {
			if (socket.closed) return;
			socket.closed = true;
			setImmediate(() => socket.handlers.close?.());
		};
		socket.close = close;
		socket.terminate = close;
		socket.send = (message) => parser.parse(message);
		socket.on = (event, handler) => (socket.handlers[event] = handler);
		socket.removeListener = (event, handler) => {
			if (socket.handlers[event] === handler) delete socket.handlers[event];
		};
		socket.once = () => {};
		const headers = { 'sec-websocket-protocol': 'mqtt' };
		const request = { headers: { asObject: headers, get: (name) => headers[name.toLowerCase()] }, user };
		listener(socket, request, Promise.resolve({ status: 200 }), () => {});
		send(socket, { cmd: 'connect', protocolId: 'MQTT', clientId, clean, ...v5 });
		await waitFor(() => ofCommand(socket, 'connack').length > 0);
		socket.session = [...server.mqtt.sessions].find((session) => session.sessionId === clientId);
		return socket;
	};
	return { connect, sessions: server.mqtt.sessions };
}

module.exports = { mqttListener, ofCommand, payloads, send };
