const assert = require('node:assert');
const { EventEmitter } = require('node:events');
const mqttPacket = require('mqtt-packet');
const { ensureSystemTables, seedUsers, setupTestDBPath } = require('../testUtils');
const { table } = require('#src/resources/databases');
const Resources = require('#src/resources/Resources');
const { Resource } = require('#src/resources/Resource');
const { handleApplication } = require('#src/server/mqtt');
const { _liveSubscriptionCount, _tickNow } = require('#src/server/liveSubscriptionAuth');
const { closeCauseOf } = require('#src/server/mqttMetrics');
const { server } = require('#src/server/Server');
const { forComponent } = require('#src/utility/logging/harper_logger');
const { setMainIsWorker } = require('#js/server/threads/manageThreads');
const { waitFor } = require('../waitFor');
require('#src/server/serverHelpers/serverUtilities');

const NOT_AUTHORIZED = 0x87;
const UNSPECIFIED_ERROR = 0x80;
const TOPIC_FILTER_INVALID = 0x8f;
const TOPIC_NAME_INVALID = 0x90;

const anonymous = undefined;
// no username: a named principal absent from hdb_user is revoked by live re-authorization
const unprivileged = { role: { permission: {} } };
const superUser = { role: { permission: { super_user: true } } };

let sequence = 0;
function protectedTable() {
	const name = `NotAuthorized${++sequence}`;
	const T = table({
		table: name,
		database: `mqtt_not_authorized_${name}`,
		audit: true,
		attributes: [{ name: 'id', isPrimaryKey: true }, { name: 'value' }],
	});
	Resources.resources.set(name, T, { mqtt: true });
	return name;
}

function mqttListener() {
	let listener;
	const mqtt = { sessions: new Set(), events: new EventEmitter() };
	const server = { ws: (fn) => ((listener = fn), []), socket: () => ({}), mqtt };
	handleApplication({ options: { getAll: () => ({ webSocket: {} }) }, server });
	const open = (user, login) => {
		const socket = { sends: [], handlers: {}, closes: 0, terminations: 0, _socket: { remoteAddress: '127.0.0.1' } };
		socket.close = () => socket.closes++;
		// a terminated ws emits 'close' straight away, without waiting on the peer
		socket.terminate = () => {
			socket.terminations++;
			setImmediate(() => socket.handlers.close?.());
		};
		socket.send = (message) => socket.sends.push(message);
		socket.on = (event, handler) => (socket.handlers[event] = handler);
		socket.removeListener = (event, handler) => {
			if (socket.handlers[event] === handler) delete socket.handlers[event];
		};
		socket.once = () => {};
		const headers = { 'sec-websocket-protocol': 'mqtt' };
		listener(
			socket,
			{ headers: { asObject: headers, get: (name) => headers[name.toLowerCase()] }, user, loginRecord: login },
			Promise.resolve({ status: 200 }),
			() => {}
		);
		return { socket, sessions: mqtt.sessions };
	};
	open.mqtt = mqtt;
	return open;
}

async function connect(
	open,
	{
		user = anonymous,
		protocolVersion = 5,
		properties,
		clientId = `not-authorized-${++sequence}`,
		clean = true,
		username,
		password,
		will,
		keepalive,
		beforeConnect,
		login,
	} = {}
) {
	const { socket, sessions } = open(user, login);
	if (beforeConnect) {
		// the listener takes its user in a promise reaction
		await new Promise((resolve) => setImmediate(resolve));
		await beforeConnect();
	}
	const registeredBefore = new Set(sessions);
	const parse = () => {
		const parser = mqttPacket.parser({ protocolVersion });
		const packets = [];
		parser.on('packet', (packet) => packets.push(packet));
		for (const sent of socket.sends) parser.parse(sent);
		return packets;
	};
	const write = (packet) => socket.handlers.message(mqttPacket.generate(packet, { protocolVersion }));
	write({
		cmd: 'connect',
		protocolId: 'MQTT',
		protocolVersion,
		clientId,
		clean,
		properties,
		username,
		password,
		will,
		keepalive,
	});
	await waitFor(() => parse().find((packet) => packet.cmd === 'connack'), { message: 'no CONNACK' });
	// the listener's registry is shared by every client of this suite, so a client is told apart by identity
	const session = [...sessions].find((registered) => !registeredBefore.has(registered));
	let messageId = 0;
	return {
		socket,
		sessions,
		session,
		parse,
		connack: parse().find((packet) => packet.cmd === 'connack'),
		send: write,
		async request(packet, answer) {
			const id = ++messageId;
			write({ messageId: id, ...packet });
			const found = () => parse().find((candidate) => candidate.cmd === answer && candidate.messageId === id);
			await waitFor(found, { message: () => `no ${answer} for ${packet.cmd}; got ${parse().map((p) => p.cmd)}` });
			return found();
		},
		subscribe(topics, qos = 1) {
			const subscriptions = [].concat(topics).map((topic) => ({ topic, qos, nl: false, rap: false, rh: 0 }));
			return this.request({ cmd: 'subscribe', subscriptions }, 'suback');
		},
		publish(topic, qos = 1, value = 1) {
			const payload = Buffer.from(JSON.stringify({ id: 'a', value }));
			return this.request(
				{ cmd: 'publish', topic, payload, qos, retain: false, dup: false },
				qos === 2 ? 'pubrec' : 'puback'
			);
		},
	};
}

function captureLog(method) {
	const logger = forComponent('mqtt');
	const original = logger[method];
	const lines = [];
	logger[method] = (...args) => lines.push(args);
	return {
		lines,
		restore: () => {
			if (original === undefined) delete logger[method];
			else logger[method] = original;
		},
	};
}

describe('mqtt.ts reason codes for a refused request', () => {
	let open;
	before(() => {
		setupTestDBPath();
		setMainIsWorker(true);
		if (!Resources.resources) Resources.resetResources();
		open = mqttListener();
	});

	describe('SUBACK', () => {
		it('reports a request with no user as Not authorized, with "Must login"', async () => {
			const client = await connect(open);
			const suback = await client.subscribe(`${protectedTable()}/#`);
			assert.deepStrictEqual(suback.granted, [NOT_AUTHORIZED]);
			assert.strictEqual(suback.properties?.reasonString, 'Must login');
		});

		it('reports a user without permission as Not authorized, with the access violation message', async () => {
			const client = await connect(open, { user: unprivileged });
			const suback = await client.subscribe(`${protectedTable()}/#`);
			assert.deepStrictEqual(suback.granted, [NOT_AUTHORIZED]);
			assert.strictEqual(suback.properties?.reasonString, 'Unauthorized access to resource');
		});

		it('still grants a permitted principal', async () => {
			const client = await connect(open, { user: superUser });
			const suback = await client.subscribe(`${protectedTable()}/#`);
			assert.deepStrictEqual(suback.granted, [1]);
			assert.strictEqual(suback.properties?.reasonString, undefined);
		});

		it('keeps an unknown topic at "topic filter invalid"', async () => {
			const client = await connect(open);
			const suback = await client.subscribe(`NoSuchResource${++sequence}/#`);
			assert.deepStrictEqual(suback.granted, [TOPIC_FILTER_INVALID]);
		});

		it('keeps 0x80, the only failure code of MQTT 3.1.1, for a request with no user', async () => {
			const client = await connect(open, { protocolVersion: 4 });
			const suback = await client.subscribe(`${protectedTable()}/#`);
			assert.deepStrictEqual(suback.granted, [UNSPECIFIED_ERROR]);
		});

		it('keeps the order of a mixed result and describes the first refusal', async () => {
			const client = await connect(open);
			const suback = await client.subscribe([`NoSuchResource${++sequence}/#`, `${protectedTable()}/#`]);
			assert.deepStrictEqual(suback.granted, [TOPIC_FILTER_INVALID, NOT_AUTHORIZED]);
			assert.match(suback.properties?.reasonString, /^The topic NoSuchResource\d+\/# does not exist/);
		});

		it('sends no reason string to a client that turned problem information off', async () => {
			const client = await connect(open, { properties: { requestProblemInformation: false } });
			const suback = await client.subscribe(`${protectedTable()}/#`);
			assert.deepStrictEqual(suback.granted, [NOT_AUTHORIZED]);
			assert.strictEqual(suback.properties?.reasonString, undefined);
		});

		it('trims a long reason string to its byte limit without splitting a character', async () => {
			const client = await connect(open);
			// the message is "The topic <topic> does not exist…": the 10-byte prefix and 245 ASCII bytes put the
			// first 2-byte character on byte 255, so the 256-byte cut falls between its two halves
			const suback = await client.subscribe(`${'x'.repeat(245)}${'é'.repeat(10)}`);
			const { reasonString } = suback.properties;
			assert.strictEqual(Buffer.byteLength(reasonString), 255);
			assert.ok(!reasonString.includes('�'), 'a character was cut in half');
		});

		describe('against the largest packet the client accepts', () => {
			const filterCount = 20;
			const encodedSize = (reasonString) =>
				mqttPacket.generate(
					{
						cmd: 'suback',
						messageId: 1,
						granted: new Array(filterCount).fill(NOT_AUTHORIZED),
						properties: reasonString ? { reasonString } : undefined,
					},
					{ protocolVersion: 5 }
				).length;
			const refuse = async (maximumPacketSize) => {
				const client = await connect(open, { properties: { maximumPacketSize } });
				const name = protectedTable();
				const filters = Array.from({ length: filterCount }, (_, i) => `${name}/${i}`);
				const suback = await client.subscribe(filters);
				const raw = client.socket.sends.at(-1);
				return { suback, size: raw.length };
			};

			it('drops a reason string that would push the packet over the limit', async () => {
				const limit = encodedSize();
				assert.ok(encodedSize('Must login') > limit + 10, 'the string must not fit in the old fixed allowance');
				const { suback, size } = await refuse(limit + 10);
				assert.deepStrictEqual(suback.granted, new Array(filterCount).fill(NOT_AUTHORIZED));
				assert.strictEqual(suback.properties?.reasonString, undefined);
				assert.ok(size <= limit + 10, `${size} bytes exceeds the limit`);
			});

			it('sends the reason string when the packet fits exactly, and drops it one byte under', async () => {
				const fits = encodedSize('Must login');
				const exact = await refuse(fits);
				assert.strictEqual(exact.suback.properties?.reasonString, 'Must login');
				assert.strictEqual(exact.size, fits);
				const under = await refuse(fits - 1);
				assert.strictEqual(under.suback.properties?.reasonString, undefined);
				assert.strictEqual(under.size, encodedSize());
			});
		});
	});

	describe('DISCONNECT for a durable session whose subscription is refused on resume', () => {
		for (const [label, resumingUser, reasonString] of [
			['no user', anonymous, 'Must login'],
			['a user without permission', unprivileged, 'Unauthorized access to resource'],
		]) {
			it(`reports ${label} as Not authorized`, async () => {
				const name = protectedTable();
				const clientId = `resume-${++sequence}`;
				const original = await connect(open, { user: superUser, clientId, clean: false });
				await original.subscribe(`${name}/#`);
				original.socket.handlers.close();
				const resumed = await connect(open, { user: resumingUser, clientId, clean: false });
				const disconnect = () => resumed.parse().find((packet) => packet.cmd === 'disconnect');
				await waitFor(disconnect, { message: () => `no DISCONNECT; got ${resumed.parse().map((p) => p.cmd)}` });
				assert.strictEqual(disconnect().reasonCode, NOT_AUTHORIZED);
				assert.strictEqual(disconnect().properties?.reasonString, reasonString);
			});
		}
	});

	describe('PUBACK and PUBREC', () => {
		it('reports a request with no user as Not authorized, with "Must login"', async () => {
			const client = await connect(open);
			const puback = await client.publish(`${protectedTable()}/a`, 1);
			assert.strictEqual(puback.reasonCode, NOT_AUTHORIZED);
			assert.strictEqual(puback.properties?.reasonString, 'Must login');
		});

		it('answers a QoS 2 PUBLISH with a failed PUBREC', async () => {
			const client = await connect(open);
			const pubrec = await client.publish(`${protectedTable()}/a`, 2);
			assert.strictEqual(pubrec.reasonCode, NOT_AUTHORIZED);
		});

		it('reports a user without permission as Not authorized', async () => {
			const client = await connect(open, { user: unprivileged });
			const puback = await client.publish(`${protectedTable()}/a`, 1);
			assert.strictEqual(puback.reasonCode, NOT_AUTHORIZED);
			assert.strictEqual(puback.properties?.reasonString, 'Unauthorized access to resource');
		});

		it('sends no reason string to a client that turned problem information off', async () => {
			const client = await connect(open, { properties: { requestProblemInformation: false } });
			const puback = await client.publish(`${protectedTable()}/a`, 1);
			assert.strictEqual(puback.reasonCode, NOT_AUTHORIZED);
			assert.strictEqual(puback.properties?.reasonString, undefined);
		});

		it('keeps an unknown topic at "topic name invalid"', async () => {
			const client = await connect(open);
			const puback = await client.publish(`NoSuchResource${++sequence}/a`, 1);
			assert.strictEqual(puback.reasonCode, TOPIC_NAME_INVALID);
		});

		it('delivers a permitted publish and nothing from a refused one', async () => {
			const name = protectedTable();
			const subscriber = await connect(open, { user: superUser });
			await subscriber.subscribe(`${name}/#`);
			const refused = await (await connect(open)).publish(`${name}/a`, 1, 'refused');
			assert.strictEqual(refused.reasonCode, NOT_AUTHORIZED);
			const accepted = await (await connect(open, { user: superUser })).publish(`${name}/a`, 1, 'accepted');
			assert.strictEqual(accepted.reasonCode, 0);
			const delivered = () =>
				subscriber
					.parse()
					.filter((packet) => packet.cmd === 'publish')
					.map((packet) => JSON.parse(packet.payload).value);
			await waitFor(() => delivered().includes('accepted'), { message: () => `delivered ${delivered()}` });
			// the refused publish was answered first, so a leak would have been delivered ahead of the accepted one
			assert.deepStrictEqual(delivered(), ['accepted']);
		});
	});

	/** A subscription the test feeds by hand, so it controls when, and after what, each update arrives. */
	function handFedTopic() {
		const name = `HandFed${++sequence}`;
		const feed = { nexts: 0, returned: 0, deliver: undefined };
		class HandFed extends Resource {
			static subscribe() {
				const iterator = {
					next: () => {
						feed.nexts++;
						return new Promise((resolve) => (feed.deliver = (update) => resolve({ value: update, done: false })));
					},
					return: () => {
						feed.returned++;
						return Promise.resolve({ done: true });
					},
				};
				return { [Symbol.asyncIterator]: () => iterator, end() {} };
			}
		}
		Resources.resources.set(name, HandFed, { mqtt: true });
		return { name, feed };
	}

	async function subscribed(user = superUser, protocolVersion = 5) {
		const { name, feed } = handFedTopic();
		const client = await connect(open, { user, protocolVersion });
		assert.ok(client.sessions.has(client.session), 'the CONNECT did not register a session');
		await client.subscribe(`${name}/#`);
		await waitFor(() => feed.deliver, { message: 'the session never read its subscription' });
		return { name, feed, client };
	}

	const publishesSent = (client) => client.parse().filter((packet) => packet.cmd === 'publish');

	describe('a delivery to a connected session', () => {
		for (const protocolVersion of [4, 5]) {
			it(`sends a plain Uint8Array view as a valid PUBLISH (protocol ${protocolVersion})`, async () => {
				const { name, feed, client } = await subscribed(superUser, protocolVersion);
				// as decoded from the transaction log on a worker other than the publisher's
				const view = new Uint8Array([0xee, 104, 105, 0xee]).subarray(1, 3);
				feed.deliver({ type: 'message', id: 'k', value: { contentType: 'application/octet-stream', data: view } });
				await waitFor(() => publishesSent(client).length === 1, { message: 'no PUBLISH was sent' });
				const [publish] = publishesSent(client);
				assert.strictEqual(publish.topic, `${name}/k`);
				assert.strictEqual(publish.payload.toString(), 'hi');
				assert.strictEqual(client.socket.terminations, 0);
			});

			it(`closes the connection when a message cannot be serialized (protocol ${protocolVersion})`, async () => {
				const { feed, client } = await subscribed(superUser, protocolVersion);
				const error = captureLog('error');
				try {
					const value = {
						toJSON() {
							throw new Error('unserializable');
						},
					};
					feed.deliver({ type: 'message', id: 'k', value });
					await waitFor(() => !client.sessions.has(client.session), { message: 'the session was left registered' });
					assert.strictEqual(client.socket.terminations, 1, 'the connection was left open');
					assert.ok(error.lines.some((line) => line[0]?.message === 'unserializable'));
				} finally {
					error.restore();
				}
			});
		}
	});

	describe('a delivery that reaches a disconnected session', () => {
		// the message built without the topic must be caught too, so the filter is on its wording, not on the fixture's names
		const raceErrors = (error) =>
			error.lines.filter((line) => /while trying to send/.test(String(line[0]?.message ?? line[0])));

		it('is dropped by the session once the client has left, neither sent nor logged as an error', async () => {
			const { feed, client } = await subscribed();
			const error = captureLog('error');
			try {
				client.socket.handlers.close();
				feed.deliver({ type: 'message', id: 'k', value: { value: 1 }, version: 1 });
				await waitFor(() => feed.returned === 1, { message: 'the delivery loop did not stop' });
				assert.strictEqual(feed.nexts, 1, 'the session read past the dropped delivery');
				assert.strictEqual(publishesSent(client).length, 0);
				assert.deepStrictEqual(raceErrors(error), [], 'an expected disconnect race must not be an error');
				assert.strictEqual(client.sessions.has(client.session), false, 'the session was left registered');
			} finally {
				error.restore();
			}
		});

		it('names the topic at debug level, not as an error, when a failed delivery has aborted the connection', async () => {
			const { feed: failing, client } = await subscribed();
			const sibling = handFedTopic();
			await client.subscribe(`${sibling.name}/#`);
			await waitFor(() => sibling.feed.deliver, { message: 'the session never read the second subscription' });
			const debug = captureLog('debug');
			const error = captureLog('error');
			try {
				const value = {
					toJSON() {
						// read by the session after this send fails and aborts the connection, before onClose ends the session
						sibling.feed.deliver({ type: 'message', id: 'k', value: { value: 1 }, version: 1 });
						throw new Error('unserializable');
					},
				};
				failing.deliver({ type: 'message', id: 'k', value });
				const ours = () => debug.lines.filter((line) => String(line[0]).includes(`${sibling.name}/k`));
				await waitFor(() => ours().length > 0, { message: 'no debug line naming the topic' });
				assert.match(String(ours()[0][0]), new RegExp(`aborted while trying to send message to ${sibling.name}/k`));
				assert.deepStrictEqual(raceErrors(error), [], 'an expected disconnect race must not be an error');
				await waitFor(() => sibling.feed.returned === 1, { message: 'the delivery loop did not stop' });
				assert.strictEqual(sibling.feed.nexts, 1, 'the session read past the refused delivery');
				assert.strictEqual(publishesSent(client).length, 0);
				await waitFor(() => !client.sessions.has(client.session), { message: 'the session was left registered' });
			} finally {
				debug.restore();
				error.restore();
			}
		});

		it('still logs a failed send as an error', async () => {
			const { name, feed, client } = await subscribed();
			const error = captureLog('error');
			try {
				client.socket.send = () => {
					throw new Error(`send failed for ${name}`);
				};
				feed.deliver({ type: 'message', id: 'k', value: { value: 1 }, version: 1 });
				await waitFor(() => error.lines.some((line) => String(line[0]?.message).includes(`send failed for ${name}`)), {
					message: 'the send failure was not logged',
				});
				await waitFor(() => feed.returned === 1, { message: 'the delivery loop did not stop' });
				await waitFor(() => !client.sessions.has(client.session), { message: 'the session was left registered' });
				assert.strictEqual(client.socket.terminations, 1, 'the connection was left open');
			} finally {
				error.restore();
			}
		});
	});

	describe('CONNACK', () => {
		const BAD_CREDENTIALS = 0x86;
		const BAD_CREDENTIALS_311 = 4;
		const NOT_AUTHORIZED_311 = 5;
		const SERVER_UNAVAILABLE_311 = 3;
		const versions = [
			{ name: 'v5', protocolVersion: 5, badCredentials: BAD_CREDENTIALS, notAuthorized: NOT_AUTHORIZED, other: 0x80 },
			{
				name: 'v3.1.1',
				protocolVersion: 4,
				badCredentials: BAD_CREDENTIALS_311,
				notAuthorized: NOT_AUTHORIZED_311,
				other: SERVER_UNAVAILABLE_311,
			},
		];
		const codeOf = (connack, protocolVersion) => (protocolVersion === 5 ? connack.reasonCode : connack.returnCode);
		let originalGetUser;
		before(() => {
			originalGetUser = server.getUser;
			server.getUser = async () => {
				throw new Error('wrong password');
			};
		});
		after(() => {
			server.getUser = originalGetUser;
			delete open.mqtt.authorizeClient;
			delete open.mqtt.requireAuthentication;
		});
		afterEach(() => {
			delete open.mqtt.authorizeClient;
			delete open.mqtt.requireAuthentication;
		});
		const refuseWith = (error) => {
			open.mqtt.authorizeClient = () => {
				throw error;
			};
		};

		for (const { name, protocolVersion, badCredentials, notAuthorized, other } of versions) {
			describe(name, () => {
				it('refuses a wrong password with the bad-credentials code', async () => {
					const { connack } = await connect(open, { protocolVersion, username: 'someone', password: 'wrong' });
					assert.strictEqual(codeOf(connack, protocolVersion), badCredentials);
				});

				it('refuses an anonymous client when authentication is required with the bad-credentials code', async () => {
					open.mqtt.requireAuthentication = true;
					const { connack } = await connect(open, { protocolVersion });
					assert.strictEqual(codeOf(connack, protocolVersion), badCredentials);
				});

				it('reports an authorizeClient refusal carrying an HTTP 403 statusCode as Not authorized', async () => {
					refuseWith(Object.assign(new Error('denied'), { statusCode: 403 }));
					const { connack } = await connect(open, { protocolVersion });
					assert.strictEqual(codeOf(connack, protocolVersion), notAuthorized);
				});

				it('maps a numeric HTTP status in error.code instead of passing it through', async () => {
					refuseWith(Object.assign(new Error('denied'), { code: 403 }));
					const { connack } = await connect(open, { protocolVersion });
					assert.strictEqual(codeOf(connack, protocolVersion), notAuthorized);
				});

				it('reports a bare authorizeClient error as Not authorized', async () => {
					refuseWith(new Error('nope'));
					const { connack } = await connect(open, { protocolVersion });
					assert.strictEqual(codeOf(connack, protocolVersion), notAuthorized);
				});

				it('sends no code outside the refusal range for an unrelated numeric error.code', async () => {
					refuseWith(Object.assign(new Error('nope'), { code: 500 }));
					const { connack } = await connect(open, { protocolVersion });
					assert.strictEqual(codeOf(connack, protocolVersion), notAuthorized);
				});

				it('reports a failure after authorizeClient as a generic refusal', async () => {
					// the registry is a shared Set, so the throwing stub shadows `add` on it only for this connect
					open.mqtt.sessions.add = () => {
						throw new Error('session store unavailable');
					};
					try {
						const { connack } = await connect(open, { protocolVersion });
						assert.strictEqual(codeOf(connack, protocolVersion), other);
					} finally {
						delete open.mqtt.sessions.add;
					}
				});
			});
		}

		it('passes on a v5 refusal code the error names, and not to a 3.1.1 client', async () => {
			refuseWith(Object.assign(new Error('banned'), { code: 0x8a }));
			assert.strictEqual((await connect(open, { protocolVersion: 5 })).connack.reasonCode, 0x8a);
			assert.strictEqual((await connect(open, { protocolVersion: 4 })).connack.returnCode, NOT_AUTHORIZED_311);
		});

		it('does not send a v5 reason code that is not allowed in a CONNACK', async () => {
			refuseWith(Object.assign(new Error('bad'), { code: 0x8e }));
			assert.strictEqual((await connect(open, { protocolVersion: 5 })).connack.reasonCode, NOT_AUTHORIZED);
		});

		it('passes on a 3.1.1 refusal code the error names, and not to a v5 client', async () => {
			refuseWith(Object.assign(new Error('unavailable'), { code: 3 }));
			assert.strictEqual((await connect(open, { protocolVersion: 4 })).connack.returnCode, 3);
			assert.strictEqual((await connect(open, { protocolVersion: 5 })).connack.reasonCode, NOT_AUTHORIZED);
		});
	});
});

async function closedAsNotAuthorized(client) {
	await waitFor(() => client.socket.closes > 0, { message: 'the connection was not closed' });
	const last = client.parse().at(-1);
	assert.deepStrictEqual([last.cmd, last.reasonCode], ['disconnect', NOT_AUTHORIZED]);
}

describe('mqtt.ts CONNECT through a component’s server.getUser', () => {
	const userModule = require('#src/security/user');
	const { databases } = require('#src/resources/databases');
	let open;
	let originalGetUser;
	before(async () => {
		setupTestDBPath();
		await ensureSystemTables();
		setMainIsWorker(true);
		if (!Resources.resources) Resources.resetResources();
		open = mqttListener();
		originalGetUser = server.getUser;
	});
	after(() => (server.getUser = originalGetUser));
	afterEach(() => seedUsers());

	it('keeps the user a memoizing component returns as its first login tracked it, so a drop still revokes it', async () => {
		await seedUsers([
			{
				username: 'mqtt_memoized',
				active: true,
				role: { id: 'mqtt_memoized_role', permission: { super_user: true } },
			},
		]);
		// a component that memoizes the user it built, as a copy without the original's provenance
		const memoized = structuredClone(userModule.getUserWithRole('mqtt_memoized'));
		server.getUser = async () => memoized;
		const topic = `${protectedTable()}/#`;
		const backed = await connect(open, { username: 'mqtt_memoized', password: 'secret' });
		assert.deepStrictEqual((await backed.subscribe(topic)).granted, [1]);
		await databases.system.hdb_user.delete('mqtt_memoized');
		const after = await connect(open, { username: 'mqtt_memoized', password: 'secret' });

		assert.strictEqual(backed.session.user, memoized, 'the first connection keeps what the component returned');
		assert.strictEqual(userModule.isRecordlessPrincipal(memoized), false, 'its record was read at the first login');
		assert.strictEqual(after.connack.reasonCode, NOT_AUTHORIZED, 'its record was dropped');
		for (const client of [backed, after]) client.socket.handlers.close();
	});

	it('keeps a held connection’s memoized user as its CONNECT tracked it when an HTTP login returns it after a drop', async () => {
		const { authentication } = require('#src/security/auth');
		const { Headers } = require('#src/server/serverHelpers/Headers');
		await seedUsers([
			{
				username: 'mqtt_memoized_http',
				active: true,
				role: { id: 'mqtt_memoized_http_role', permission: { super_user: true } },
			},
		]);
		const memoized = structuredClone(userModule.getUserWithRole('mqtt_memoized_http'));
		server.getUser = async () => memoized;
		const held = await connect(open, { username: 'mqtt_memoized_http', password: 'secret' });
		assert.deepStrictEqual((await held.subscribe(`${protectedTable()}/#`)).granted, [1]);
		await databases.system.hdb_user.delete('mqtt_memoized_http');
		const response = await authentication(
			{
				headers: {
					asObject: { authorization: 'Basic ' + Buffer.from('mqtt_memoized_http:secret').toString('base64') },
				},
				method: 'GET',
				pathname: '/',
				ip: '10.0.0.1',
				isOperationsServer: true,
			},
			async () => ({ status: 200, headers: new Headers(), body: {} })
		);
		assert.strictEqual(
			response.status,
			401,
			'the HTTP login is refused once the record its first login read was dropped'
		);

		assert.strictEqual(userModule.isRecordlessPrincipal(memoized), false);
		await closedAsNotAuthorized(held);
		held.socket.handlers.close();
	});

	it('checks a connection that a login’s own record admitted against that record, though its memoized user is recordless', async () => {
		await seedUsers([
			{ username: 'mqtt_admitting', active: true, role: { id: 'mqtt_admitting_role', permission: {} } },
		]);
		const shared = { username: 'mqtt_shared_subject', role: { permission: { super_user: true } } };
		server.getUser = async () => shared;
		const unbacked = await connect(open, { username: 'mqtt_token_login', password: 'token' });
		const admitted = await connect(open, { username: 'mqtt_admitting', password: 'secret' });
		await databases.system.hdb_user.delete('mqtt_admitting');

		try {
			assert.strictEqual(userModule.isRecordlessPrincipal(shared), true, 'its first login had no record');
			assert.deepStrictEqual((await unbacked.subscribe(`${protectedTable()}/#`)).granted, [1]);
			await closedAsNotAuthorized(admitted);
			assert.strictEqual(unbacked.socket.closes, 0);
		} finally {
			// no recheck revokes the recordless connection's subscription
			unbacked.socket.handlers.close();
			admitted.socket.handlers.close();
		}
	});

	it('keeps checking a repeated login against the record that first admitted it, once that record is dropped', async () => {
		await seedUsers([{ username: 'mqtt_alias_login', active: true, role: { id: 'mqtt_alias_role', permission: {} } }]);
		const shared = { username: 'mqtt_alias_subject', role: { permission: { super_user: true } } };
		server.getUser = async () => shared;
		const first = await connect(open, { username: 'mqtt_alias_login', password: 'secret' });
		assert.deepStrictEqual((await first.subscribe(`${protectedTable()}/#`)).granted, [1]);
		await databases.system.hdb_user.delete('mqtt_alias_login');
		const again = await connect(open, { username: 'mqtt_alias_login', password: 'secret' });
		try {
			assert.strictEqual(again.connack.reasonCode, NOT_AUTHORIZED);
		} finally {
			first.socket.handlers.close();
			again.socket.handlers.close();
		}
	});

	it('checks a later CONNECT of a memoized user against its first, so a role downgraded since is not current', async () => {
		await seedUsers([
			{
				username: 'mqtt_downgraded',
				active: true,
				role: { id: 'mqtt_downgraded_role', role: 'mqtt_downgraded_role', permission: { super_user: true } },
			},
		]);
		const memoized = structuredClone(userModule.getUserWithRole('mqtt_downgraded'));
		server.getUser = async () => memoized;
		const first = await connect(open, { username: 'mqtt_downgraded', password: 'secret' });
		await databases.system.hdb_role.put({
			id: 'mqtt_downgraded_role',
			role: 'mqtt_downgraded_role',
			permission: { super_user: false },
		});
		const later = await connect(open, { username: 'mqtt_downgraded', password: 'secret' });
		try {
			assert.deepStrictEqual((await later.subscribe(`${protectedTable()}/#`)).granted, [NOT_AUTHORIZED]);
		} finally {
			first.socket.handlers.close();
			later.socket.handlers.close();
		}
	});

	it('refuses a CONNECT that read a role downgraded before a later CONNECT of the same memoized user completed', async () => {
		await seedUsers([
			{
				username: 'mqtt_raced',
				active: true,
				role: { id: 'mqtt_raced_role', role: 'mqtt_raced_role', permission: { super_user: true } },
			},
		]);
		let userChanges = 0;
		userModule.onUserChange(() => userChanges++);
		const memoized = structuredClone(userModule.getUserWithRole('mqtt_raced'));
		const pending = [];
		server.getUser = () => new Promise((resolve) => pending.push(() => resolve(memoized)));
		const earlier = connect(open, { username: 'mqtt_raced', password: 'secret' });
		await waitFor(() => pending.length === 1, { message: 'the earlier CONNECT never reached getUser' });
		const changesBefore = userChanges;
		await databases.system.hdb_role.put({ id: 'mqtt_raced_role', role: 'mqtt_raced_role', permission: {} });
		await waitFor(() => userChanges > changesBefore, { message: 'the downgrade was never notified' });
		const later = connect(open, { username: 'mqtt_raced', password: 'secret' });
		await waitFor(() => pending.length === 2, { message: 'the later CONNECT never reached getUser' });
		pending[1]();
		const laterClient = await later;
		pending[0]();
		const earlierClient = await earlier;
		try {
			assert.deepStrictEqual((await earlierClient.subscribe(`${protectedTable()}/#`)).granted, [NOT_AUTHORIZED]);
		} finally {
			earlierClient.socket.handlers.close();
			laterClient.socket.handlers.close();
		}
	});

	it('refuses a copy of a user dropped while a login under another name resolved', async () => {
		await seedUsers([
			{ username: 'mqtt_copied', active: true, role: { id: 'mqtt_copied_role', permission: { super_user: true } } },
		]);
		server.getUser = async () => {
			const copied = structuredClone(userModule.getUserWithRole('mqtt_copied'));
			await databases.system.hdb_user.delete('mqtt_copied');
			return copied;
		};
		const client = await connect(open, { username: 'mqtt_copied_login', password: 'token' });
		try {
			assert.strictEqual(client.session.user.username, 'mqtt_copied');
			assert.deepStrictEqual((await client.subscribe(`${protectedTable()}/#`)).granted, [NOT_AUTHORIZED]);
		} finally {
			client.socket.handlers.close();
		}
	});

	it('revokes such a copy at the next pass on an unaudited hdb_user, where the drop leaves no tombstone', async () => {
		await seedUsers([
			{
				username: 'mqtt_unaudited',
				active: true,
				role: { id: 'mqtt_unaudited_role', permission: { super_user: true } },
			},
		]);
		const userTable = databases.system.hdb_user;
		const audited = userTable.audit;
		server.getUser = async () => {
			const copied = structuredClone(userModule.getUserWithRole('mqtt_unaudited'));
			await userTable.delete('mqtt_unaudited');
			userTable.primaryStore.removeSync('mqtt_unaudited');
			return copied;
		};
		userTable.audit = false;
		let client;
		try {
			client = await connect(open, { username: 'mqtt_unaudited_login', password: 'token' });
			assert.strictEqual(client.session.user.username, 'mqtt_unaudited');
			assert.deepStrictEqual((await client.subscribe(`${protectedTable()}/#`)).granted, [1], 'nothing shows a change');
			const subscription = client.session.subscriptions.at(-1);
			await _tickNow();
			assert.strictEqual(subscription.closed, true, 'its own name is re-read, and no record has it');
		} finally {
			userTable.audit = audited;
			client?.socket.handlers.close();
		}
	});

	it('classes a memoized user a record-backed login reached first as recordless for a login no record admitted', async () => {
		await seedUsers([{ username: 'mqtt_backing', active: true, role: { id: 'mqtt_backing_role', permission: {} } }]);
		const shared = { username: 'mqtt_backed_subject', role: { permission: { super_user: true } } };
		server.getUser = async () => shared;
		const backed = await connect(open, { username: 'mqtt_backing', password: 'secret' });
		const token = await connect(open, { username: 'mqtt_token_only', password: 'token' });
		await databases.system.hdb_user.delete('mqtt_backing');
		try {
			assert.deepStrictEqual((await token.subscribe(`${protectedTable()}/#`)).granted, [1], 'no record admitted it');
			await closedAsNotAuthorized(backed);
			assert.strictEqual(token.socket.closes, 0);
		} finally {
			token.socket.handlers.close();
			backed.socket.handlers.close();
		}
	});
});

describe('mqtt.ts connection of a user who is disabled or dropped', () => {
	const userModule = require('#src/security/user');
	const { databases } = require('#src/resources/databases');
	let open;
	let username;
	const clients = [];
	before(async () => {
		setupTestDBPath();
		await ensureSystemTables();
		setMainIsWorker(true);
		if (!Resources.resources) Resources.resetResources();
		open = mqttListener();
	});
	beforeEach(async () => {
		username = `mqtt_disabled_${++sequence}`;
		await seedUsers([
			{ username, active: true, role: { id: `${username}_role`, permission: { super_user: true } } },
			{ username: `${username}_other`, active: true, role: { id: `${username}_other_role`, permission: {} } },
		]);
	});
	afterEach(async () => {
		for (const client of clients.splice(0)) client.socket.handlers.close?.();
		await seedUsers();
		for (const suffix of ['_early', '_unknown']) await databases.system.hdb_user.delete(username + suffix);
	});

	const alter = async (name, changes) => {
		const users = databases.system.hdb_user;
		await users.put({ ...(await users.get(name)), ...changes });
	};
	const disable = (name = username) => alter(name, { active: false });
	const drop = (name = username) => databases.system.hdb_user.delete(name);
	const connectAs = async (user, options) => {
		const client = await connect(open, { user, ...options });
		clients.push(client);
		return client;
	};
	const connectUser = (options) => connectAs(userModule.getUserWithRole(username), options);
	const closed = (client) => waitFor(() => client.socket.closes > 0, { message: 'the connection was not closed' });
	/** Resolves once the change has been notified and rechecked, by a connection whose own user it also disables. */
	const rechecked = async (change) => {
		const other = await connectAs(userModule.getUserWithRole(`${username}_other`));
		await change();
		await disable(`${username}_other`);
		await closed(other);
	};
	const stored = async (topicTable, id = 'a') => {
		return (await databases[`mqtt_not_authorized_${topicTable}`][topicTable].get(id))?.value;
	};

	for (const [label, end] of [
		['disabled', () => disable()],
		['dropped', () => drop()],
	]) {
		it(`is closed as Not authorized once its user is ${label}, and publishes nothing more`, async () => {
			const topicTable = protectedTable();
			const client = await connectUser({ keepalive: 60 });
			assert.ok(client.session.keepaliveTimer);
			const publish = (value) => ({
				cmd: 'publish',
				topic: `${topicTable}/a`,
				payload: Buffer.from(JSON.stringify({ id: 'a', value })),
				qos: 1,
				retain: true,
			});
			assert.strictEqual((await client.request(publish('before'), 'puback')).reasonCode, 0);
			await end();
			await closed(client);
			const disconnect = client.parse().at(-1);
			assert.strictEqual(disconnect.cmd, 'disconnect');
			assert.strictEqual(disconnect.reasonCode, NOT_AUTHORIZED);
			assert.strictEqual(closeCauseOf(client.socket), 'not-authorized');
			assert.ok(!client.session.keepaliveTimer, 'the close, not its keepalive, now drops a silent client');
			client.send({ ...publish('after'), messageId: 99 });
			await new Promise((resolve) => setTimeout(resolve, 50));
			assert.strictEqual(await stored(topicTable), 'before');
			assert.strictEqual(client.parse().at(-1).cmd, 'disconnect', 'nothing is answered after the DISCONNECT');
		});
	}

	it('is closed without a packet for an MQTT 3.1.1 client', async () => {
		const client = await connectUser({ protocolVersion: 4 });
		const sent = client.socket.sends.length;
		await disable();
		await closed(client);
		assert.strictEqual(client.socket.sends.length, sent);
	});

	it('is closed when its user is dropped, though nothing recorded how that user was resolved', async () => {
		const client = await connectAs({ ...superUser, username });
		await drop();
		await closed(client);
		assert.strictEqual(client.parse().at(-1).reasonCode, NOT_AUTHORIZED);
	});

	const recreate = async () => {
		const users = databases.system.hdb_user;
		const { __createdtime__, ...record } = await users.get(username);
		await drop();
		await waitFor(() => Date.now() > __createdtime__ + 1);
		await users.put(record);
		assert.notStrictEqual((await users.get(username)).__createdtime__, __createdtime__);
	};
	for (const [label, principal] of [
		['', () => userModule.getUserWithRole(username)],
		[' and nothing recorded how it was resolved', () => ({ ...superUser, username })],
	])
		it(`refuses a CONNECT whose user was dropped and created again since it authenticated${label}`, async () => {
			const client = await connectAs(principal(), { beforeConnect: recreate });
			assert.strictEqual(client.connack.reasonCode, NOT_AUTHORIZED);
			const again = await connectAs(principal());
			assert.strictEqual(again.connack.reasonCode, 0, 'the new account connects');
		});

	it('ends a held account by its record alone', () => {
		const [held] = userModule.holdAccounts(userModule.getUserWithRole(username));
		const record = userModule.readUserRecord(username);
		assert.strictEqual(held.createdTime, record.__createdtime__);
		assert.strictEqual(userModule.isAccountEnded(held, record), false);
		assert.strictEqual(userModule.isAccountEnded(held, { ...record, role: 'another', password: 'another' }), false);
		assert.strictEqual(userModule.isAccountEnded(held, { ...record, active: false }), true);
		assert.strictEqual(
			userModule.isAccountEnded(held, { ...record, __createdtime__: record.__createdtime__ + 1 }),
			true
		);
		assert.strictEqual(userModule.isAccountEnded(held, undefined), true);
	});

	const loginRecord = () => userModule.userRecordVersions(username);
	it('is closed when the login of its HTTP request is disabled, though its user has another name', async () => {
		const client = await connectAs(userModule.getUserWithRole(`${username}_other`), { login: loginRecord() });
		assert.strictEqual(client.connack.reasonCode, 0);
		await disable();
		await closedAsNotAuthorized(client);
	});

	it('is closed when the login of its HTTP request is disabled, though its user was first resolved for a login no record backs', async () => {
		const shared = { ...superUser, username: `${username}_component` };
		userModule.trackUserRecords(shared, userModule.userRecordVersions(shared.username));
		assert.strictEqual(userModule.isRecordlessPrincipal(shared), true);
		const unbacked = await connectAs(shared);
		const client = await connectAs(shared, { login: loginRecord() });
		await disable();
		await closedAsNotAuthorized(client);
		assert.strictEqual(unbacked.socket.closes, 0);
	});

	it('is closed when its user is disabled, though a component first built that user before its record existed', async () => {
		const memoized = { ...superUser, username: `${username}_early` };
		userModule.trackUserRecords(memoized, userModule.userRecordVersions(memoized.username));
		await databases.system.hdb_user.put({
			...(await databases.system.hdb_user.get(username)),
			username: memoized.username,
		});
		const client = await connectAs(memoized, { login: userModule.readLoginRecord(memoized.username) });
		await disable(memoized.username);
		await closedAsNotAuthorized(client);
	});

	it('is not closed for a login another request resolved its shared user with', async () => {
		const shared = { ...superUser, username: `${username}_component` };
		userModule.trackUserRecords(shared, loginRecord());
		const client = await connectAs(shared, { login: userModule.readLoginRecord(`${username}_session`) });
		await rechecked(() => disable());
		assert.strictEqual(client.socket.closes, 0);
	});

	it('is held to the record its login was read under, though the user was created again before it resolved', async () => {
		const login = loginRecord();
		await recreate();
		const client = await connectAs(userModule.getUserWithRole(username), { login });
		assert.strictEqual(client.connack.reasonCode, NOT_AUTHORIZED);
	});

	it('drops a will left by a crash when its user is disabled while its recovery resolves the user', async () => {
		const { replayLastWill } = require('#src/server/DurableSubscriptionsSession');
		const topicTable = protectedTable();
		const client = await connectUser({
			clientId: `recovered-will-${topicTable}`,
			will: { topic: `${topicTable}/a`, payload: Buffer.from('{"value":"will"}'), qos: 0, retain: true },
		});
		const will = await databases.system.hdb_session_will.get(client.session.willId);
		const getUser = server.getUser;
		server.getUser = async (name) => {
			const user = userModule.getUserWithRole(name);
			await disable();
			return user;
		};
		try {
			assert.strictEqual(await replayLastWill(will), true);
		} finally {
			server.getUser = getUser;
		}
		assert.strictEqual(await stored(topicTable), undefined);
	});

	it('is closed when the login a bearer validator claimed is disabled, though its user has another name', async () => {
		const principal = userModule.withLoginRecord(
			userModule.cloneUserView(userModule.getUserWithRole(`${username}_other`)),
			loginRecord()
		);
		// a cached principal is handed out as another copy
		const client = await connectAs(userModule.cloneUserView(principal));
		await disable();
		await closedAsNotAuthorized(client);
	});

	it('connects a recreated user by certificate, though a component still returns the user it memoized', async () => {
		const memoized = { ...superUser, username };
		userModule.trackUserRecords(memoized, loginRecord());
		await recreate();
		const client = await connectAs(userModule.certificatePrincipal(memoized), { login: loginRecord() });
		assert.strictEqual(client.connack.reasonCode, 0);
	});

	it('is closed when the login that admitted it is disabled, though a component returned another stored user', async () => {
		const getUser = server.getUser;
		server.getUser = async () => userModule.getUserWithRole(`${username}_other`);
		let client;
		try {
			client = await connect(open, { username, password: 'secret' });
		} finally {
			server.getUser = getUser;
		}
		clients.push(client);
		assert.strictEqual(client.session.user.username, `${username}_other`);
		await disable();
		await closedAsNotAuthorized(client);
	});

	it('is sent nothing after its own DISCONNECT', async () => {
		const client = await connectUser();
		client.send({ cmd: 'disconnect' });
		await waitFor(() => client.socket.closes === 1, { message: 'the DISCONNECT was not handled' });
		const sent = client.socket.sends.length;
		await rechecked(() => disable());
		assert.strictEqual(client.socket.sends.length, sent);
	});

	it('stays open when another user is disabled, or its own record changes otherwise', async () => {
		const client = await connectUser();
		await rechecked(() => alter(username, { role: `${username}_other_role` }));
		assert.strictEqual(client.socket.closes, 0);
	});

	it('stays open for a principal no hdb_user record backs', async () => {
		const scoped = await connectAs({ ...superUser, username, _scopedToken: true });
		const unbacked = await connectAs({ ...superUser, username: `${username}_unknown` });
		await rechecked(async () => {
			await disable();
			await databases.system.hdb_user.put({ username: `${username}_unknown`, active: false });
		});
		assert.strictEqual(scoped.socket.closes, 0, 'a scoped token only shares the name');
		assert.strictEqual(unbacked.socket.closes, 0);
	});

	it('refuses a CONNECT whose user was disabled after it authenticated', async () => {
		const user = userModule.getUserWithRole(username);
		await disable();
		const client = await connectAs(user);
		assert.strictEqual(client.connack.reasonCode, NOT_AUTHORIZED);
	});

	it('drops the will of a disabled user, and deletes its row', async () => {
		const topicTable = protectedTable();
		const clientId = `disabled-will-${sequence}`;
		const client = await connectUser({
			clientId,
			will: { topic: `${topicTable}/will`, payload: Buffer.from('{"value":"will"}'), qos: 0, retain: true },
		});
		const { willId } = client.session;
		const wills = databases.system.hdb_session_will;
		assert.ok(await wills.get(willId));
		await disable();
		await closed(client);
		await alter(username, { active: true });
		client.socket.handlers.close();
		await waitFor(async () => !(await wills.get(willId)), { message: 'the will row was not deleted' });
		assert.strictEqual(await stored(topicTable, 'will'), undefined);
	});

	it('drops a will left by a crash when its user was disabled, or dropped and created again', async () => {
		const { replayLastWill } = require('#src/server/DurableSubscriptionsSession');
		const topicTable = protectedTable();
		const wills = databases.system.hdb_session_will;
		const orphan = async (id) => {
			const client = await connectUser({
				clientId: `orphaned-will-${topicTable}-${id}`,
				will: { topic: `${topicTable}/${id}`, payload: Buffer.from('{"value":"will"}'), qos: 0, retain: true },
			});
			return wills.get(client.session.willId);
		};
		assert.strictEqual(await replayLastWill(await orphan('active')), true);
		assert.strictEqual(await stored(topicTable, 'active'), 'will');
		const recreated = await orphan('recreated');
		const disabled = await orphan('disabled');
		await disable();
		assert.strictEqual(await replayLastWill(disabled), true);
		await recreate();
		await alter(username, { active: true });
		assert.strictEqual(await replayLastWill(recreated), true);
		for (const id of ['disabled', 'recreated']) assert.strictEqual(await stored(topicTable, id), undefined, id);
	});

	for (const [label, end] of [
		['while connected', (client) => disable().then(() => closed(client))],
		[
			'after the connection closed',
			(client) => {
				client.socket.handlers.close();
				return disable();
			},
		],
	])
		it(`refuses a publish still waiting behind another when its user is disabled ${label}`, async () => {
			const name = `Held${++sequence}`;
			const published = [];
			let finishFirst;
			class Held extends Resource {
				static async publish(_target, data) {
					published.push(data.value);
					if (published.length === 1) await new Promise((resolve) => (finishFirst = resolve));
				}
			}
			Resources.resources.set(name, Held, { mqtt: true });
			const client = await connectUser();
			for (const value of [1, 2])
				client.send({
					cmd: 'publish',
					topic: `${name}/a`,
					payload: Buffer.from(JSON.stringify({ value })),
					qos: 1,
					messageId: value,
				});
			await waitFor(() => finishFirst, { message: 'the first publish never started' });
			const waiting = client.session.publishing.get(`${name}/a`);
			await end(client);
			finishFirst();
			await assert.rejects(waiting, { name: 'SessionEndedError' });
			assert.deepStrictEqual(published, [1]);
		});

	it('is no longer watched once it closes', async () => {
		const watched = _liveSubscriptionCount();
		const client = await connectUser();
		assert.strictEqual(_liveSubscriptionCount(), watched + 1);
		client.socket.handlers.close();
		assert.strictEqual(_liveSubscriptionCount(), watched);
	});
});
