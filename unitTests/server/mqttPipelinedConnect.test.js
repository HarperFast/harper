const assert = require('node:assert');
const { EventEmitter } = require('node:events');
const { setTimeout: delay } = require('node:timers/promises');
const mqttPacket = require('mqtt-packet');
const { setupTestDBPath, ensureSystemTables } = require('../testUtils');
const { table } = require('#src/resources/databases');
const Resources = require('#src/resources/Resources');
const { handleApplication, MAX_BYTES_BEFORE_CONNECT, MAX_PACKETS_BEFORE_SESSION } = require('#src/server/mqtt');
const { server } = require('#src/server/Server');
const { ClientError } = require('#src/utility/errors/hdbError');
const { setMainIsWorker } = require('#src/server/threads/manageThreads');
const { waitFor } = require('../waitFor');
require('#src/server/serverHelpers/serverUtilities');

const superUser = { username: 'pipelined-connect', role: { permission: { super_user: true } } };
const BAD_CREDENTIALS = 0x86;
const generate = (packet, protocolVersion = 5) => mqttPacket.generate(packet, { protocolVersion });

let sequence = 0;

function mqttListener() {
	let listener;
	const sockets = [];
	const mqtt = { sessions: new Set(), events: new EventEmitter() };
	mqtt.events.on('error', () => {});
	handleApplication({
		options: { getAll: () => ({ webSocket: {} }) },
		server: { ws: (fn) => ((listener = fn), []), socket: () => ({}), mqtt },
	});
	const open = (user) => {
		const socket = Object.assign(new EventEmitter(), {
			sends: [],
			readyState: 1,
			_socket: { remoteAddress: '203.0.113.7' },
			close() {
				if (socket.readyState === 1) socket.readyState = 2;
			},
			terminate() {
				if (socket.readyState === 3) return;
				socket.readyState = 2;
				setImmediate(() => socket.readyState !== 3 && socket.emit('close'));
			},
			send(message) {
				socket.sends.push(message);
			},
		});
		socket.once('close', () => {
			socket.readyState = 3;
		});
		const headers = { 'sec-websocket-protocol': 'mqtt' };
		listener(
			socket,
			{ headers: { asObject: headers, get: (name) => headers[name.toLowerCase()] }, user },
			Promise.resolve({ status: 200 }),
			() => {}
		);
		sockets.push(socket);
		const client = {
			socket,
			sessions: mqtt.sessions,
			send: (...packets) => socket.emit('message', Buffer.concat(packets)),
			packets() {
				const parser = mqttPacket.parser({ protocolVersion: 5 });
				const packets = [];
				parser.on('packet', (packet) => packets.push(packet));
				for (const sent of socket.sends) parser.parse(sent);
				return packets;
			},
			commands: () => client.packets().map((packet) => packet.cmd),
			open: () => socket.readyState === 1,
		};
		return client;
	};
	open.events = mqtt.events;
	open.closeAll = () => {
		for (const socket of sockets.splice(0)) if (socket.readyState !== 3) socket.emit('close');
	};
	return open;
}

const connectPacket = (clientId, credentials = {}) =>
	generate({ cmd: 'connect', protocolId: 'MQTT', protocolVersion: 5, clientId, clean: true, ...credentials });
const subscribePacket = (topic, messageId = 1) =>
	generate({ cmd: 'subscribe', messageId, subscriptions: [{ topic, qos: 1 }] });
const publishPacket = (topic, value, messageId, retain = true) =>
	generate({
		cmd: 'publish',
		topic,
		payload: Buffer.from(JSON.stringify({ value })),
		qos: messageId === undefined ? 0 : 1,
		messageId,
		retain,
	});

function topicTable() {
	const name = `PipelinedConnect${++sequence}`;
	const T = table({
		table: name,
		database: `pipelined_${name}`,
		attributes: [{ name: 'id', isPrimaryKey: true }, { name: 'value' }],
	});
	Resources.resources.set(name, T, { mqtt: true });
	return { T, name };
}

function holdLogins() {
	const attempts = [];
	server.getUser = (username, password) =>
		new Promise((resolve, reject) => attempts.push({ username, password, accept: () => resolve(superUser), reject }));
	return attempts;
}

describe('MQTT packets sent right behind a CONNECT that carries credentials (harper#3033)', function () {
	this.timeout(30_000);
	let open;
	let getUser;
	before(async () => {
		setupTestDBPath();
		await ensureSystemTables();
		setMainIsWorker(true);
		if (!Resources.resources) Resources.resetResources();
		getUser = server.getUser;
		open = mqttListener();
	});
	afterEach(() => {
		server.getUser = getUser;
		open.closeAll();
	});

	async function subscribedClient(name) {
		const subscriber = open(superUser);
		subscriber.send(connectPacket(`subscriber-${name}`), subscribePacket(`${name}/#`));
		await waitFor(() => subscriber.commands().includes('suback'));
		return subscriber;
	}
	const delivered = (client) =>
		client
			.packets()
			.filter((packet) => packet.cmd === 'publish')
			.map((packet) => [packet.topic, JSON.parse(packet.payload.toString()).value]);

	it('serves a SUBSCRIBE and a PUBLISH that arrive while the password check is pending', async () => {
		const { T, name } = topicTable();
		const attempts = holdLogins();
		const watcher = await subscribedClient(name);
		const client = open();
		client.send(
			connectPacket('pipelined-held', { username: 'someone', password: Buffer.from('secret') }),
			subscribePacket(`${name}/#`),
			publishPacket(`${name}/a`, 'first', 7)
		);
		await waitFor(() => attempts.length === 1);
		await delay(20);
		assert.ok(client.open(), 'the connection was closed while its password was being checked');
		assert.deepStrictEqual(client.commands(), []);
		assert.ok(!(await T.get('a')), 'a publish behind a refused or pending CONNECT took effect');

		attempts[0].accept();
		await waitFor(() => ['puback', 'suback'].every((command) => client.commands().includes(command)));
		const commands = client.commands();
		assert.strictEqual(commands[0], 'connack');
		assert.strictEqual(client.packets()[0].reasonCode, 0);
		// the retained message it published is also sent to the subscription it made
		assert.deepStrictEqual(commands.filter((command) => command !== 'publish').sort(), ['connack', 'puback', 'suback']);
		await waitFor(() => delivered(watcher).length === 1);
		assert.deepStrictEqual(delivered(watcher), [[`${name}/a`, 'first']]);

		watcher.send(publishPacket(`${name}/b`, 'second'));
		await waitFor(() => delivered(client).some(([topic, value]) => topic === `${name}/b` && value === 'second'));
		client.socket.emit('close');
		watcher.socket.emit('close');
	});

	it('serves packets that arrive in reads of their own while the password check is pending', async () => {
		const { name } = topicTable();
		const attempts = holdLogins();
		const client = open();
		client.send(connectPacket('pipelined-reads', { username: 'someone', password: Buffer.from('secret') }));
		await waitFor(() => attempts.length === 1);
		client.send(subscribePacket(`${name}/#`));
		client.send(publishPacket(`${name}/a`, 'first', 3));
		await delay(20);
		assert.ok(client.open(), 'the connection was closed while its password was being checked');
		attempts[0].accept();
		await waitFor(() => ['puback', 'suback'].every((command) => client.commands().includes(command)));
		assert.strictEqual(client.commands()[0], 'connack');
		client.socket.emit('close');
	});

	it('works through the user store: a correct password, then a wrong one', async () => {
		const { T, name } = topicTable();
		const admitted = open();
		admitted.send(
			connectPacket('pipelined-real-ok', { username: 'admin', password: Buffer.from('password') }),
			subscribePacket(`${name}/#`),
			publishPacket(`${name}/a`, 'first', 1)
		);
		await waitFor(() => admitted.commands().includes('puback'));
		assert.strictEqual(admitted.commands()[0], 'connack');
		assert.strictEqual(admitted.packets()[0].reasonCode, 0);
		assert.strictEqual((await T.get('a'))?.value, 'first');
		admitted.socket.emit('close');

		const refused = open();
		refused.send(
			connectPacket('pipelined-real-bad', { username: 'admin', password: Buffer.from('not-the-password') }),
			subscribePacket(`${name}/#`),
			publishPacket(`${name}/b`, 'never', 1)
		);
		await waitFor(() => !refused.open());
		await delay(20);
		const packets = refused.packets();
		assert.deepStrictEqual(
			packets.map((packet) => packet.cmd),
			['connack']
		);
		assert.strictEqual(packets[0].reasonCode, BAD_CREDENTIALS);
		assert.ok(!(await T.get('b')), 'a publish behind a refused CONNECT took effect');
		assert.ok(![...refused.sessions].some((session) => session.sessionId === 'pipelined-real-bad'));
	});

	it('takes nothing behind a refused CONNECT into effect, and answers it with one CONNACK', async () => {
		const { T, name } = topicTable();
		const attempts = holdLogins();
		const client = open();
		client.send(
			connectPacket('pipelined-refused', { username: 'someone', password: Buffer.from('wrong') }),
			subscribePacket(`${name}/#`),
			publishPacket(`${name}/a`, 'never', 5)
		);
		await waitFor(() => attempts.length === 1);
		attempts[0].reject(new ClientError('Invalid password', 401));
		await waitFor(() => !client.open());
		await delay(20);
		const packets = client.packets();
		assert.deepStrictEqual(
			packets.map((packet) => packet.cmd),
			['connack']
		);
		assert.strictEqual(packets[0].reasonCode, BAD_CREDENTIALS);
		assert.ok(!(await T.get('a')), 'a publish behind a refused or pending CONNECT took effect');
		assert.deepStrictEqual(
			[...client.sessions].filter((session) => session.sessionId === 'pipelined-refused'),
			[]
		);
	});

	it('starts the publishes that waited in the order they arrived', async () => {
		const { name } = topicTable();
		const attempts = holdLogins();
		const watcher = await subscribedClient(name);
		const client = open();
		const COUNT = 50;
		client.send(
			connectPacket('pipelined-order', { username: 'someone', password: Buffer.from('secret') }),
			...Array.from({ length: COUNT }, (_, value) => publishPacket(`${name}/a`, value, value + 1, false))
		);
		await waitFor(() => attempts.length === 1);
		attempts[0].accept();
		await waitFor(() => delivered(watcher).length === COUNT);
		assert.deepStrictEqual(
			delivered(watcher).map(([, value]) => value),
			Array.from({ length: COUNT }, (_, value) => value)
		);
		client.socket.emit('close');
		watcher.socket.emit('close');
	});

	it('closes a connection that sends more packets than may wait for its CONNECT', async () => {
		const attempts = holdLogins();
		const client = open();
		const ping = generate({ cmd: 'pingreq' });
		client.send(
			connectPacket('pipelined-flood', { username: 'someone', password: Buffer.from('secret') }),
			...Array.from({ length: MAX_PACKETS_BEFORE_SESSION + 10 }, () => ping)
		);
		await waitFor(() => !client.open());
		assert.deepStrictEqual(client.commands(), [], 'nothing answers a connection that flooded before its CONNACK');
		attempts[0]?.accept();
		await delay(20);
		assert.deepStrictEqual(client.commands(), []);
	});

	it('holds as many packets as the limit allows behind a CONNECT, and serves them', async () => {
		const attempts = holdLogins();
		const client = open();
		const ping = generate({ cmd: 'pingreq' });
		client.send(
			connectPacket('pipelined-at-limit', { username: 'someone', password: Buffer.from('secret') }),
			...Array.from({ length: MAX_PACKETS_BEFORE_SESSION }, () => ping)
		);
		await waitFor(() => attempts.length === 1);
		attempts[0].accept();
		await waitFor(() => client.commands().filter((cmd) => cmd === 'pingresp').length === MAX_PACKETS_BEFORE_SESSION);
		assert.strictEqual(client.commands()[0], 'connack');
		assert.ok(client.open());
		client.socket.emit('close');
	});

	it('drops what waited for a connection that closed during the password check, and makes no session for it', async () => {
		const { T, name } = topicTable();
		const attempts = holdLogins();
		const disconnected = [];
		const record = (...args) => disconnected.push(args);
		open.events.on('disconnected', record);
		try {
			const client = open();
			client.send(
				connectPacket('pipelined-left', { username: 'someone', password: Buffer.from('secret') }),
				subscribePacket(`${name}/#`),
				publishPacket(`${name}/a`, 'never', 4)
			);
			await waitFor(() => attempts.length === 1);
			client.socket.emit('close');
			await waitFor(() => disconnected.length === 1);
			assert.strictEqual(disconnected[0][0], undefined, 'the event is given a session only once there is one');
			attempts[0].accept();
			await delay(20);
			assert.deepStrictEqual(client.commands(), []);
			assert.ok(!(await T.get('a')), 'a publish from a connection that left took effect');
			assert.ok(![...client.sessions].some((session) => session.sessionId === 'pipelined-left'));
		} finally {
			open.events.removeListener('disconnected', record);
		}
	});

	it('sends no CONNACK to a connection that closed during its password check, when the check then fails', async () => {
		const { name } = topicTable();
		const attempts = holdLogins();
		const client = open();
		client.send(
			connectPacket('pipelined-left-refused', { username: 'someone', password: Buffer.from('secret') }),
			subscribePacket(`${name}/#`)
		);
		await waitFor(() => attempts.length === 1);
		client.socket.emit('close');
		attempts[0].reject(new ClientError('Invalid password', 401));
		await delay(20);
		assert.deepStrictEqual(client.commands(), []);
	});

	it('leaves a connection that was closing when its password check failed to close on its own', async () => {
		const { name } = topicTable();
		const attempts = holdLogins();
		const client = open();
		client.send(connectPacket('pipelined-closing-refused', { username: 'someone', password: Buffer.from('secret') }));
		await waitFor(() => attempts.length === 1);
		client.socket.close();
		attempts[0].reject(new ClientError('Invalid password', 401));
		await delay(20);
		assert.deepStrictEqual(client.commands(), []);
		client.send(publishPacket(`${name}/a`, 'never', 14));
		await delay(20);
		assert.strictEqual(client.socket.readyState, 2, 'a closing connection was terminated for a later read');
	});

	it('drops what waited when the CONNECT fails after its session was made', async () => {
		const { T, name } = topicTable();
		const attempts = holdLogins();
		const client = open();
		const sessions = client.sessions;
		sessions.add = () => {
			delete sessions.add;
			throw new Error('the session could not be registered');
		};
		try {
			client.send(
				connectPacket('pipelined-register-fails', { username: 'someone', password: Buffer.from('secret') }),
				publishPacket(`${name}/a`, 'never', 9)
			);
			await waitFor(() => attempts.length === 1);
			attempts[0].accept();
			await waitFor(() => !client.open());
		} finally {
			delete sessions.add;
		}
		await delay(20);
		assert.deepStrictEqual(client.commands(), ['connack']);
		assert.ok(client.packets()[0].reasonCode !== 0, 'the CONNECT was accepted');
		assert.ok(!(await T.get('a')), 'a publish behind a CONNECT that failed took effect');
	});

	it('drops what waited when the CONNACK cannot be sent', async () => {
		const { T, name } = topicTable();
		const attempts = holdLogins();
		const client = open();
		const send = client.socket.send;
		client.socket.send = () => {
			client.socket.send = send;
			throw new Error('the CONNACK could not be written');
		};
		client.send(
			connectPacket('pipelined-connack-fails', { username: 'someone', password: Buffer.from('secret') }),
			publishPacket(`${name}/a`, 'never', 11),
			generate({ cmd: 'pingreq' })
		);
		await waitFor(() => attempts.length === 1);
		attempts[0].accept();
		await waitFor(() => client.commands().includes('disconnect'));
		await delay(0);
		assert.ok(!client.commands().includes('pingresp'), 'a packet behind a CONNECT with no CONNACK was served');
		assert.ok(!client.commands().includes('puback'), 'a publish behind a CONNECT with no CONNACK was acknowledged');
		assert.ok(!(await T.get('a')), 'a publish behind a CONNECT with no CONNACK took effect');
	});

	it('drops what waited when a connected listener closes the connection', async () => {
		const { T, name } = topicTable();
		const attempts = holdLogins();
		const client = open();
		let closed = false;
		const closeIt = () => {
			closed = true;
			client.socket.close();
		};
		open.events.once('connected', closeIt);
		try {
			client.send(
				connectPacket('pipelined-listener-closes', { username: 'someone', password: Buffer.from('secret') }),
				publishPacket(`${name}/a`, 'never', 12),
				generate({ cmd: 'pingreq' })
			);
			await waitFor(() => attempts.length === 1);
			attempts[0].accept();
			await waitFor(() => closed);
			await delay(0);
		} finally {
			open.events.removeListener('connected', closeIt);
		}
		assert.ok(!client.commands().includes('pingresp'), 'a packet behind a closed connection was served');
		assert.ok(!client.commands().includes('puback'), 'a publish behind a closed connection was acknowledged');
		assert.ok(!(await T.get('a')), 'a publish behind a closed connection took effect');
	});

	it('drops what waited when a connected listener ends the connection through closeConnection', async () => {
		const { T, name } = topicTable();
		const attempts = holdLogins();
		const client = open();
		let closed = false;
		const closeIt = (session) => {
			closed = true;
			session.closeConnection();
		};
		open.events.once('connected', closeIt);
		try {
			client.send(
				connectPacket('pipelined-listener-close-connection', { username: 'someone', password: Buffer.from('secret') }),
				publishPacket(`${name}/a`, 'never', 13),
				generate({ cmd: 'pingreq' })
			);
			await waitFor(() => attempts.length === 1);
			attempts[0].accept();
			await waitFor(() => closed);
			// long enough for a PUBLISH that wrongly started to commit before the read below
			await delay(20);
		} finally {
			open.events.removeListener('connected', closeIt);
		}
		assert.ok(!client.open(), 'the connection stayed open');
		assert.ok(!client.commands().includes('pingresp'), 'a packet behind a closing connection was served');
		assert.ok(!client.commands().includes('puback'), 'a publish behind a closing connection was acknowledged');
		assert.ok(!(await T.get('a')), 'a publish behind a closing connection took effect');
	});

	it('does not resume a durable session whose connected listener ended the connection', async () => {
		const { name } = topicTable();
		const connect = () => {
			const client = open(superUser);
			client.send(connectPacket('pipelined-resume-closing', { clean: false }));
			return client;
		};
		const first = connect();
		first.send(subscribePacket(`${name}/#`));
		await waitFor(() => first.commands().includes('suback'));
		open.closeAll();
		let present = null;
		let resumed = 0;
		const closeIt = (session) => {
			present = !!session.sessionWasPresent;
			session.resume = () => resumed++;
			session.closeConnection();
		};
		open.events.once('connected', closeIt);
		try {
			connect();
			// the connection is closing by the CONNACK, so none is sent; the replay step follows the listener in one turn
			await waitFor(() => present !== null);
		} finally {
			open.events.removeListener('connected', closeIt);
		}
		assert.strictEqual(present, true, 'the second connection did not find the session');
		assert.strictEqual(resumed, 0);
	});

	it('makes no session for a connection whose next read was malformed, even if the check returns before its close', async () => {
		const { T, name } = topicTable();
		const attempts = holdLogins();
		const client = open();
		client.send(
			connectPacket('pipelined-malformed', { username: 'someone', password: Buffer.from('secret') }),
			publishPacket(`${name}/a`, 'never', 6)
		);
		await waitFor(() => attempts.length === 1);
		client.send(Buffer.from([0xff, 0xff, 0xff, 0xff, 0xff, 0xff]));
		attempts[0].accept();
		await waitFor(() => !client.open());
		await delay(20);
		assert.deepStrictEqual(client.commands(), []);
		assert.ok(!(await T.get('a')), 'a publish behind a malformed read took effect');
		assert.ok(![...client.sessions].some((session) => session.sessionId === 'pipelined-malformed'));
	});

	it('serves what a client sent ahead of its DISCONNECT, and nothing it sent after', async () => {
		const { name } = topicTable();
		const attempts = holdLogins();
		const watcher = await subscribedClient(name);
		const client = open();
		client.send(
			connectPacket('pipelined-disconnect', { username: 'someone', password: Buffer.from('secret') }),
			publishPacket(`${name}/a`, 'before', undefined, false),
			generate({ cmd: 'disconnect', reasonCode: 0 }),
			publishPacket(`${name}/a`, 'after', undefined, false)
		);
		await waitFor(() => attempts.length === 1);
		attempts[0].accept();
		await waitFor(() => delivered(watcher).length > 0);
		await delay(50);
		assert.deepStrictEqual(delivered(watcher), [[`${name}/a`, 'before']]);
		assert.ok(!client.open());
		watcher.socket.emit('close');
	});

	it('refuses a second CONNECT behind one whose password is being checked, and makes no session', async () => {
		const attempts = holdLogins();
		const client = open();
		const connect = connectPacket('pipelined-twice', { username: 'someone', password: Buffer.from('secret') });
		client.send(connect, connect);
		await waitFor(() => !client.open());
		assert.strictEqual(attempts.length, 1, 'the second CONNECT started a credential check of its own');
		attempts[0].accept();
		await delay(20);
		assert.deepStrictEqual(client.commands(), []);
		assert.ok(![...client.sessions].some((session) => session.sessionId === 'pipelined-twice'));
	});

	it('closes a connection that sends more bytes behind a CONNECT than may wait for its password check', async () => {
		const { T, name } = topicTable();
		const attempts = holdLogins();
		const client = open();
		const large = Buffer.alloc(MAX_BYTES_BEFORE_CONNECT + 1024, 0x61);
		client.send(connectPacket('pipelined-large', { username: 'someone', password: Buffer.from('secret') }));
		await waitFor(() => attempts.length === 1);
		client.send(generate({ cmd: 'publish', topic: `${name}/a`, payload: large, qos: 0, retain: true }, 5));
		await waitFor(() => !client.open());
		attempts[0].accept();
		await delay(20);
		assert.deepStrictEqual(client.commands(), []);
		assert.ok(!(await T.get('a')), 'a publish over the byte limit took effect');
	});

	it('leaves a CONNECT with no credentials, and a packet after the CONNACK, as they were', async () => {
		const { name } = topicTable();
		const client = open(superUser);
		client.send(connectPacket('pipelined-plain'));
		await waitFor(() => client.commands().includes('connack'));
		client.send(subscribePacket(`${name}/#`));
		await waitFor(() => client.commands().includes('suback'));
		assert.deepStrictEqual(client.commands(), ['connack', 'suback']);
		client.socket.emit('close');
	});
});
