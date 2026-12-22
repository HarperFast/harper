'use strict';

/** @typedef {import("mqtt/build").MqttClient} MqttClient */

import assert from 'node:assert';
import { once } from 'node:events';
import { decode } from 'cbor-x';
import { waitFor } from '../waitFor.js';
import { callOperation } from './utility.js';
import { setupTestApp, baseUrl, wsBaseUrl, mqttUrl, mqttsUrl, testHost } from './setupTestApp.mjs';
import environmentManager from '#src/utility/environment/environmentManager';
const { get: env_get, setProperty } = environmentManager;
import { getThisNodeName } from '#src/server/nodeName';
import { connect, connectAsync } from 'mqtt';
import { readFileSync } from 'fs';
import { join } from 'node:path';
import { handleApplication as handleMQTTApplication } from '#src/server/mqtt';
import { SERVERS, portServer } from '#src/server/serverRegistry';

// Adapter: creates a minimal scope and delegates to the new plugin API,
// capturing socket/ws server instances so callers can call .listen() on them.
function startMQTT(config) {
	const serverInstances = [];
	const mockServer = {
		get mqtt() {
			return global.server.mqtt;
		},
		set mqtt(value) {
			global.server.mqtt = value;
		},
		socket(listener, options) {
			const instance = global.server.socket(listener, options);
			serverInstances.push(instance);
			return instance;
		},
		ws(listener, options) {
			const result = global.server.ws(listener, options);
			serverInstances.push(...(Array.isArray(result) ? result : [result]));
			return result;
		},
	};
	handleMQTTApplication({
		options: { getAll: () => config },
		server: mockServer,
	});
	return serverInstances;
}
import axios from 'axios';

async function subscribeAllowingSubackError(client, topic, options) {
	try {
		return await client.subscribeAsync(topic, options);
	} catch (error) {
		if (error.packet?.cmd === 'suback') {
			return error.packet.granted.map((qos) => ({ topic, qos }));
		}
		throw error;
	}
}

async function connectWithMessageListener(brokerUrl, options, listener) {
	const client = connect(brokerUrl, options);
	client.on('message', listener);
	const connectionAbort = new AbortController();
	const connectionTimeout = setTimeout(
		() => connectionAbort.abort(new Error(`Timed out connecting MQTT client ${options.clientId}`)),
		8000
	);
	try {
		await once(client, 'connect', { signal: connectionAbort.signal });
		return client;
	} catch (error) {
		client.off('message', listener);
		client.end(true);
		throw error;
	} finally {
		clearTimeout(connectionTimeout);
	}
}

// Waits for a server-side MQTT session event (see `server/mqtt.ts` `emitEvent`) for a specific
// clientId, rather than guessing with a fixed delay for the broker to finish some async step.
function waitForMqttSessionEvent(eventName, clientId, matches = () => true, timeoutMs = 8000, signal) {
	return new Promise((resolve, reject) => {
		let timeout;
		function cleanup() {
			clearTimeout(timeout);
			global.server.mqtt.events.off(eventName, onEvent);
			signal?.removeEventListener('abort', onAbort);
		}
		function onAbort() {
			cleanup();
			reject(signal.reason ?? new DOMException('The operation was aborted.', 'AbortError'));
		}
		function onEvent(session, ...args) {
			if (session?.sessionId !== clientId) return;
			try {
				if (matches(...args)) {
					cleanup();
					resolve();
				}
			} catch (error) {
				cleanup();
				reject(error);
			}
		}
		global.server.mqtt.events.on(eventName, onEvent);
		if (signal?.aborted) return onAbort();
		signal?.addEventListener('abort', onAbort, { once: true });
		timeout = setTimeout(() => {
			cleanup();
			reject(new Error(`Timed out waiting for MQTT ${eventName} event for client ${clientId}`));
		}, timeoutMs);
	});
}

// `client.endAsync()` only resolves once the local socket is closed — it does not wait for the
// broker to process the disconnect and tear down the session — so callers that immediately
// reconnect with the same clientId can otherwise race the broker's teardown.
async function endDurableSession(client, clientId) {
	if (!client.connected) {
		await client.endAsync();
		return;
	}
	const abortController = new AbortController();
	const tornDown = waitForMqttSessionEvent('disconnected', clientId, undefined, undefined, abortController.signal);
	try {
		await Promise.all([client.endAsync(), tornDown]);
	} finally {
		abortController.abort();
	}
}

describe('test MQTT connections and commands', function () {
	this.timeout(10000);
	let available_records;
	/** @type {MqttClient} */
	let clientV4;
	/** @type {MqttClient} */
	let clientV5;
	beforeEach(async () => {
		available_records = await setupTestApp();

		clientV4 = await connectAsync(`${wsBaseUrl}`, {
			protocolVersion: 4,
			wsOptions: {
				headers: {
					Accept: 'application/cbor',
				},
			},
		});

		clientV5 = await connectAsync(mqttsUrl, {
			protocolVersion: 5,
			rejectUnauthorized: false,
		});
	});

	it('subscribe to retained/persisted record', async function () {
		// Retained delivery is async (transaction -> persisted-record read -> serialization ->
		// setImmediate yield -> socket write -> client message event) and on a loaded CI runner
		// this has been observed taking well over the previous 8 s budget. Give this test more
		// room than the suite-level 10 s, same as the QoS=1 reconnect test below.
		this.timeout(20000);
		let path = 'VariedProps/' + available_records[1];
		// Register the message listener before subscribing so a retained message delivered
		// during the subscribe round-trip can't be missed.
		let onMessage;
		const messageReceived = new Promise((resolve, reject) => {
			onMessage = (topic, payload) => {
				try {
					assert.equal(topic, path);
					const data = decode(payload);
					assert.ok(data, 'Should have received a valid payload');
					resolve();
				} catch (e) {
					reject(e);
				}
			};
			clientV4.once('message', onMessage);
		});
		// Await the suback so a subscribe failure surfaces immediately rather than hanging
		// until the retained-message timeout.
		await clientV4.subscribeAsync(path);
		// Wait for the actual message, bounded by a backstop derived from this test's own mocha
		// timeout (rather than a hardcoded value) so the two can never race each other — a fixed
		// inner timeout close to (or exceeding) the outer mocha timeout previously meant this could
		// fail with our own message right as it also became a hairline call against mocha's timeout.
		let timer;
		try {
			await Promise.race([
				messageReceived,
				new Promise((_, reject) => {
					timer = setTimeout(() => reject(new Error('Timeout waiting for retained message')), this.timeout() - 2000);
				}),
			]);
		} finally {
			clearTimeout(timer);
			clientV4.off('message', onMessage);
		}
	});
	it('subscribe to retained/persisted record but with retain handling disabling retain messages', async function () {
		let path = 'VariedProps/' + available_records[1];
		await clientV5.subscribeAsync(path, { rh: 2 });
		await new Promise((resolve, reject) => {
			const onMessage = (topic, payload) => {
				decode(payload);
				reject(new Error('Should not receive any retained messages'));
			};
			clientV5.once('message', onMessage);
			setTimeout(() => {
				clientV5.off('message', onMessage);
				resolve();
			}, 50);
		});
	});
	it('subscribe to top level without wildcard should not match record', async function () {
		await clientV5.subscribeAsync('VariedProps/');
		await new Promise((resolve, reject) => {
			const onMessage = () => {
				reject(new Error('Should not receive any top-level messages'));
			};
			clientV5.once('message', onMessage);
			setTimeout(() => {
				clientV5.off('message', onMessage);
				resolve();
			}, 50);
		});
	});

	it('can repeatedly publish', async function () {
		// Captured before the five serial connects, so the delivery wait below is budgeted from what is
		// LEFT of this test's own mocha timeout.
		const deadline = Date.now() + this.timeout();
		const vus = 5;
		const tableName = 'SimpleRecord';
		let intervals = [];
		let clients = [];
		let received = [];
		let subscriptions = [];
		// The whole setup is inside the try: a connect that throws part-way would otherwise leave the
		// clients it did create publishing every 1 ms into every test that follows.
		try {
			for (let x = 1; x < vus + 1; x++) {
				const topic = `${tableName}/1`;

				/** @type {MqttClient} */
				const client = await connectAsync({
					clientId: `vu${x}`,
					host: testHost,
					clean: true,
					connectTimeout: 2000,
					protocol: 'mqtt',
					protocolVersion: 4,
				});
				clients.push(client);
				const subscription = (async () => {
					await client.subscribeAsync(topic);
					intervals.push(
						setInterval(() => {
							client.publish(topic, JSON.stringify({ name: 'radbot 9000', pub_time: Date.now() }), {
								qos: 1,
								retain: false,
							});
						}, 1)
					);
				})();
				// Marks it handled now; the await below is the real handler. Without this, a subscribe that
				// rejects while the loop is still connecting the next client is an unhandled rejection, which
				// takes the runner down instead of failing this test.
				subscription.catch(() => {});
				subscriptions.push(subscription);

				client.on('message', function (topic, message) {
					// message is Buffer
					let obj = JSON.parse(message.toString());
					received.push(obj);
				});

				client.on('error', function (error) {
					// message is Buffer
					console.error(error);
				});
			}
			await Promise.all(subscriptions);
			// The publishers stay running until the eleventh delivery lands. Never past the deadline: an
			// overrunning wait would be abandoned by mocha with the publishers still going.
			const waitBudget = Math.max(0, deadline - Date.now() - 2000);
			try {
				await waitFor(() => received.length > 10, { timeout: waitBudget });
			} catch (error) {
				assert.fail(
					`only ${received.length} repeated MQTT publishes arrived within ${waitBudget}ms (${error.message})`
				);
			}
		} finally {
			for (let interval of intervals) clearInterval(interval);
			// Forced: a graceful end waits on every still-unacked QoS 1 publish.
			for (let client of clients) client.end(true);
		}
		assert(received.length > 10);
		assert.equal(received[0].name, 'radbot 9000');
	});

	it('last will should be published on connection loss', async () => {
		const topic = `SimpleRecord/52`;

		/** @type {MqttClient} */
		const client_to_die = await connectAsync({
			host: testHost,
			clean: true,
			protocolVersion: 4,
			will: {
				topic,
				payload: JSON.stringify({ name: 'last will and testimony' }),
				qos: 1,
				retain: false,
			},
		});

		await clientV4.subscribeAsync(topic);

		await new Promise((resolve, reject) => {
			clientV4.once('message', function (topic, message) {
				try {
					let data = decode(message);
					// message is Buffer
					assert.deepEqual(data, { name: 'last will and testimony' });
					resolve();
				} catch (error) {
					reject(error);
				}
			});
			client_to_die.end(true); // this closes the connection without a disconnect packet
		});
	});

	it('last will should not be published on explicit disconnect', async () => {
		const topic = `SimpleRecord/53`;
		const client_to_die = await connectAsync({
			host: testHost,
			clean: true,
			protocolVersion: 4,
			will: {
				topic,
				payload: JSON.stringify({ name: 'last will and testimony' }),
				qos: 1,
				retain: false,
			},
		});
		let onMessage;
		await clientV4.subscribeAsync(topic);

		await new Promise((resolve, reject) => {
			onMessage = function (topic) {
				try {
					reject('Should not get a message on topic ' + topic);
				} catch (error) {
					reject(error);
				}
			};
			clientV4.once('message', onMessage);
			setTimeout(resolve, 50);
			client_to_die.end(); // this closes the connection with a disconnect packet
		});

		clientV4.off('message', onMessage);
	});

	it('can publish non-JSON', async () => {
		const topic = `SimpleRecord/51`;
		const client = await connectAsync({
			host: testHost,
			clean: true,
			connectTimeout: 2000,
			protocol: 'mqtt',
			protocolVersion: 4,
		});
		await client.subscribeAsync(topic);
		await new Promise((resolve) => {
			client.publish(topic, Buffer.from([1, 2, 3, 4, 5]), {
				qos: 1,
				retain: false,
			});

			client.on('message', function (topic, message) {
				// message is Buffer
				assert.deepEqual(Array.from(message), [1, 2, 3, 4, 5]);
				resolve();
			});

			client.on('error', function (error) {
				// message is Buffer
				console.error(error);
			});
		});
	});
	it('publish and subscribe are restricted', async () => {
		const topic = `SimpleRecord/51`;
		const client_authorized = await connectAsync({
			host: testHost,
			clean: true,
			connectTimeout: 2000,
			protocol: 'mqtt',
			protocolVersion: 4,
		});
		const client = await connectAsync({
			host: testHost,
			clean: true,
			connectTimeout: 2000,
			protocol: 'mqtt',
			protocolVersion: 4,
			username: 'restricted',
			password: 'restricted',
			will: {
				topic,
				payload: JSON.stringify({ name: 'last will and testimony that should not be published' }),
				qos: 1,
			},
		});
		let published_messages = [];
		const granted = await subscribeAllowingSubackError(client, topic);
		assert.equal(granted[0].qos, 128);
		await client_authorized.subscribeAsync(topic);

		await new Promise((resolve) => {
			client.publish(topic, JSON.stringify({ name: 'should not be published ' }), {
				qos: 1,
				retain: false,
			});
			client_authorized.on('message', function (topic) {
				published_messages.push(topic);
			});

			client.on('error', function (error) {
				// message is Buffer
				console.error('Error connecting to restricted client', error);
			});
			setTimeout(resolve, 50);
		});
		client.end(true); // force close to trigger the will message
		await delay(50);
		assert.equal(published_messages.length, 0);
	});
	it('can not subscribe to resource with mqtt export disabled', async () => {
		const client = await connectAsync({
			host: testHost,
			clean: true,
			connectTimeout: 2000,
			protocolVersion: 4,
		});
		const granted = await subscribeAllowingSubackError(client, 'Related/#');
		assert.equal(granted[0].qos, 128);
	});

	it('subscribe to retained record with upsert operation', async function () {
		let path = 'SimpleRecord/77';
		let client = await connectAsync(mqttUrl, {
			protocolVersion: 4,
		});
		await new Promise((resolve, reject) => {
			client.subscribeAsync(path).catch(reject);
			client.once('message', (topic, payload) => {
				JSON.parse(payload);
				resolve();
			});
			callOperation({
				operation: 'upsert',
				schema: 'data',
				table: 'SimpleRecord',
				records: [
					{
						id: '77',
						name: 'test record from operation',
					},
				],
			}).then(
				(response) => {
					response.json().then((data) => {
						console.log(data);
					});
				},
				(error) => {
					reject(error);
				}
			);
		});
		client.end();
	});
	it('subscribe to retained record with patch operations', async function () {
		this.timeout(60000);
		let path = 'SimpleRecord/78';
		let client = await connectAsync(mqttUrl, {
			clean: false,
			clientId: 'with-patches',
			protocolVersion: 4,
		});
		let headers = {
			'Content-Type': 'application/json',
		};

		let lastOnlineMessageId;
		const onlinePhaseAbort = new AbortController();
		let onMessage;
		const onlineMessagesReceived = new Promise((resolve, reject) => {
			const messages = [];
			onMessage = (topic, payload, packet) => {
				try {
					const record = JSON.parse(payload);
					messages.push(record);
					if (messages.length === 2) {
						assert.equal(messages[0].name, 'a starting point');
						assert.equal(messages[0].count, 2);
						assert.equal(messages[1].count, 3);
						assert.equal(messages[1].name, 'an updated name');
						assert.equal(messages[1].newProperty, 'new value');
						lastOnlineMessageId = packet.messageId;
						resolve();
					}
				} catch (error) {
					reject(error);
				}
			};
		});
		client.on('message', onMessage);
		let onlinePhaseComplete = false;
		try {
			await Promise.all([
				(async () => {
					await client.subscribeAsync(path, { qos: 1 });
					const lastOnlineMessageAcknowledged = waitForMqttSessionEvent(
						'acknowledged',
						'with-patches',
						(acknowledgement) => acknowledgement?.messageId === lastOnlineMessageId,
						15000,
						onlinePhaseAbort.signal
					);
					await Promise.all([
						(async () => {
							await axios.put(`${baseUrl}/SimpleRecord/78`, { name: 'a starting point', count: 2 }, { headers });
							// Small delay so the PUT notification is delivered before the PATCH; without this the
							// two messages can arrive out of order on a loaded CI runner.
							await delay(20);
							await axios.patch(
								`${baseUrl}/SimpleRecord/78`,
								{
									name: 'an updated name',
									newProperty: 'new value',
									count: { __op__: 'add', value: 1 },
								},
								{ headers }
							);
						})(),
						lastOnlineMessageAcknowledged,
					]);
				})(),
				onlineMessagesReceived,
			]);
			onlinePhaseComplete = true;
		} finally {
			onlinePhaseAbort.abort();
			client.off('message', onMessage);
			if (!onlinePhaseComplete) await endDurableSession(client, 'with-patches').catch(() => undefined);
		}
		await endDurableSession(client, 'with-patches');
		await axios.patch(
			`${baseUrl}/SimpleRecord/78`,
			{ name: 'update 2', newProperty: 'newer value', count: { __op__: 'add', value: 1 } },
			{ headers }
		);
		await axios.patch(
			`${baseUrl}/SimpleRecord/78`,
			{ name: 'update 3', count: { __op__: 'add', value: 1 } },
			{ headers }
		);
		const reconnectMessages = [];
		let reconnectTimeout;
		let reconnectSettled = false;
		let rejectReconnectMessages;
		let onReconnectError;
		let onReconnectMessage;
		const reconnectMessagesReceived = new Promise((resolve, reject) => {
			rejectReconnectMessages = reject;
			onReconnectError = (error) => {
				reconnectSettled = true;
				reject(error);
			};
			onReconnectMessage = (topic, payload) => {
				try {
					const record = JSON.parse(payload);
					reconnectMessages.push(record);
					if (reconnectMessages.length == 3) {
						assert.equal(reconnectMessages[0].name, 'update 2');
						assert.equal(reconnectMessages[0].count, 4);
						assert.equal(reconnectMessages[1].newProperty, 'newer value');
						assert.equal(reconnectMessages[1].name, 'update 3');
						assert.equal(reconnectMessages[1].count, 5);
						assert.equal(reconnectMessages[2].name, 'update 4');
						assert.equal(reconnectMessages[2].count, 6);
						reconnectSettled = true;
						resolve();
					}
				} catch (error) {
					reconnectSettled = true;
					reject(error);
				}
			};
		});
		reconnectMessagesReceived.catch(() => undefined);
		client = undefined;
		let reconnectPhaseComplete = false;
		try {
			client = await connectWithMessageListener(
				mqttUrl,
				{
					clean: false,
					clientId: 'with-patches',
					protocolVersion: 4,
				},
				onReconnectMessage
			);
			if (!reconnectSettled) {
				reconnectTimeout = setTimeout(
					() => rejectReconnectMessages(new Error('Timed out waiting for retained patch messages after reconnect')),
					8000
				);
			}
			client.on('error', onReconnectError);
			await axios.patch(
				`${baseUrl}/SimpleRecord/78`,
				{ name: 'update 4', count: { __op__: 'add', value: 1 } },
				{ headers }
			);
			await reconnectMessagesReceived;
			reconnectPhaseComplete = true;
		} finally {
			clearTimeout(reconnectTimeout);
			if (client) {
				client.off('error', onReconnectError);
				client.off('message', onReconnectMessage);
				const teardown = endDurableSession(client, 'with-patches');
				if (reconnectPhaseComplete) await teardown;
				else await teardown.catch(() => undefined);
			}
		}
	});
	it('subscribe twice', async function () {
		let client = await connectAsync(mqttUrl, {
			clean: true,
			clientId: 'test-client-sub2',
			protocolVersion: 4,
		});
		await client.subscribeAsync('SimpleRecord/22', { qos: 1 });
		await client.subscribeAsync('SimpleRecord/22', { qos: 1 });

		await new Promise((resolve) => {
			client.once('message', (topic, payload) => {
				JSON.parse(payload);
				resolve();
			});
			client.publish(
				'SimpleRecord/22',
				JSON.stringify({
					name: 'This is a test again',
				}),
				{
					retain: false,
					qos: 1,
				}
			);
		});
		await client.endAsync();
	});
	it('received binary/string messages', async function () {
		let client = await connectAsync(mqttUrl, {
			clean: true,
			clientId: 'test-client-sub2',
			protocolVersion: 4,
		});
		await client.subscribeAsync('SimpleRecord/22', { qos: 0 });
		await new Promise((resolve) => {
			client.on('message', (topic, payload) => {
				assert.equal(payload.toString(), 'This is a test of a plain string');
				resolve();
			});
			client.publish('SimpleRecord/22', 'This is a test of a plain string', {
				retain: true,
				qos: 1,
			});
		});
		await client.endAsync();
		client = await connectAsync(mqttUrl, {
			clean: true,
			clientId: 'test-client-sub2',
			protocolVersion: 4,
		});
		await new Promise((resolve, reject) => {
			client.on('message', (topic, payload) => {
				assert.equal(payload.toString(), 'This is a test of a plain string');
				resolve();
			});

			client.subscribeAsync('SimpleRecord/22', { qos: 0 }).catch(reject);
		});
		await client.endAsync();
	});
	it('subscribe and unsubscribe with mTLS', async function () {
		let server;
		await new Promise((resolve, reject) => {
			server = startMQTT({
				server: global.server,
				network: { securePort: 8884, mtls: { user: 'HDB_ADMIN', required: true } },
			})[0].listen(8884, testHost, resolve);
			server.on('error', reject);
		});
		let bad_client = await connectAsync(`mqtts://${testHost}:8884`, {
			clientId: 'test-bad-mtls',
			protocolVersion: 4,
			reconnectPeriod: 0,
		}).catch(() => null);

		let cert, fallbackCert, ca;
		for await (const certificate of databases.system.hdb_certificate.search([])) {
			if (certificate.is_authority) ca = certificate.certificate;
			else {
				// See the WSS mTLS test below for why a name mismatch can happen and why the fallback
				// is needed.
				fallbackCert ??= certificate;
				if (certificate.name === getThisNodeName()) cert = certificate;
			}
		}
		cert ??= fallbackCert;
		assert.ok(cert, 'expected a non-authority certificate record in system.hdb_certificate');
		assert.ok(cert.private_key_name, 'expected the certificate record to name its private key file');
		const private_key_path = join(env_get('rootPath'), 'keys', cert.private_key_name);
		let client = await connectAsync(`mqtts://${testHost}:8884`, {
			key: readFileSync(private_key_path),
			cert: cert.certificate,
			ca,
			// Self-signed CA in test environment; mTLS is server-side (server rejects clients without
			// a cert), so we skip client-side server-cert verification to avoid intermittent
			// "self-signed certificate in certificate chain" failures on loaded runners.
			rejectUnauthorized: false,
			clean: true,
			clientId: 'test-client-mtls',
			protocolVersion: 4,
		});

		if (bad_client && bad_client.connected) {
			throw new Error('Client should not be able to connect to mTLS without a certificate');
		}

		await client.subscribeAsync('SimpleRecord/23', { qos: 1 });
		await client.unsubscribeAsync('SimpleRecord/23');

		await new Promise((resolve, reject) => {
			client.on('message', (topic, payload) => {
				JSON.parse(payload);
				reject('Should not receive a message that we are unsubscribed to');
			});
			client.publish(
				'SimpleRecord/23',
				JSON.stringify({
					name: 'This is a test again',
				}),
				{
					retain: false,
					qos: 1,
				}
			);
			setTimeout(resolve, 50);
		});
		client.end();
	});
	it('subscribe and unsubscribe with WSS mTLS', async function () {
		let server;
		try {
			await new Promise((resolve, reject) => {
				setProperty('http_mtls', { user: 'HDB_ADMIN', required: true });
				server = startMQTT({
					server: global.server,
					webSocket: {
						securePort: 8885,
						network: { mtls: { user: 'HDB_ADMIN', required: true } },
					},
				})[0].listen(8885, testHost, resolve);
				server.on('error', reject);
			});

			let cert, fallbackCert, ca;
			for await (const certificate of databases.system.hdb_certificate.search([])) {
				if (certificate.is_authority) ca = certificate.certificate;
				else {
					// getThisNodeName() is derived from the current effective config (node.hostname, or
					// a fallback chain through the operations-API listener address), which can differ
					// from whatever this install's cert was actually generated under — e.g. an install
					// with no node.hostname set falls back to '127.0.0.1' at cert-generation time, but
					// this test process's fallback resolves through the harness's overridden, per-run
					// loopback address instead. Fall back to any non-authority cert (there's exactly one
					// in a simple, non-replicated install) rather than leaving the client with none.
					fallbackCert ??= certificate;
					if (certificate.name === getThisNodeName()) cert = certificate;
				}
			}
			cert ??= fallbackCert;
			assert.ok(cert, 'expected a non-authority certificate record in system.hdb_certificate');
			assert.ok(cert.private_key_name, 'expected the certificate record to name its private key file');
			const private_key_path = join(env_get('rootPath'), 'keys', cert.private_key_name);
			let bad_client = await connectAsync(`wss://${testHost}:8885`, {
				reconnectPeriod: 0,
				clientId: 'test-bad-mtls',
				protocolVersion: 4,
			}).catch(() => null);
			let client = await connectAsync(`wss://${testHost}:8885`, {
				key: readFileSync(private_key_path),
				cert: cert.certificate,
				ca,
				// Same rationale as the TCP mTLS test: skip client-side server-cert check.
				rejectUnauthorized: false,
				clean: true,
				reconnectPeriod: 0,
				clientId: 'test-client-mtls',
				protocolVersion: 4,
			});

			if (bad_client && bad_client.connected) {
				throw new Error('Client should not be able to connect to mTLS without a certificate');
			}

			await subscribeAllowingSubackError(client, 'SimpleRecord/23', { qos: 1 });
			await client.unsubscribeAsync('SimpleRecord/23');
			await new Promise((resolve, reject) => {
				client.on('message', (topic, payload) => {
					JSON.parse(payload);
					reject('Should not receive a message that we are unsubscribed to');
				});
				client.publish(
					'SimpleRecord/23',
					JSON.stringify({
						name: 'This is a test again',
					}),
					{
						retain: false,
						qos: 1,
					}
				);
				setTimeout(resolve, 50);
			});
			client.end();
		} finally {
			setProperty('http_mtls', false);
		}
	});

	it('subscribe to bad topic', async function () {
		const granted = await subscribeAllowingSubackError(clientV5, 'DoesNotExist/+');
		assert.equal(granted[0].qos, 0x8f);
	});
	it('Invalid packet', async function () {
		let client = await connectAsync(mqttUrl, {
			clean: true,
			clientId: 'test-client1',
			protocolVersion: 4,
		});
		// directly send an invalid packet, which should cause the connection to close
		client.stream.write(Buffer.from([67, 255]));

		await new Promise((resolve) => {
			client.on('close', resolve);
		});
	});

	const wildcardsTests = () =>
		async function () {
			const topic_expectations = {
				//'SimpleRecord/+': ['SimpleRecord/', 'SimpleRecord/44', 'SimpleRecord/47'],
				'SimpleRecord/+/33': ['SimpleRecord/sub/33'],
				'SimpleRecord/sub/+': ['SimpleRecord/sub/33'],
				'SimpleRecord/sub/+/33': ['SimpleRecord/sub/sub2/33'],
				'SimpleRecord/+/+/+': ['SimpleRecord/sub/sub2/33'],
				'SimpleRecord/+/sub2/+': ['SimpleRecord/sub/sub2/33'],
				'SimpleRecord/+/+': ['SimpleRecord/sub/33'],
				'SimpleRecord/sub/#': ['SimpleRecord/sub/33', 'SimpleRecord/sub/sub2/33'],
				'SimpleRecord/+/sub2/#': ['SimpleRecord/sub/sub2/33'],
			};
			for (const subscription_topic in topic_expectations) {
				let expected_topics = topic_expectations[subscription_topic];
				await clientV5.subscribeAsync(subscription_topic);
				let message_count = 0;
				let message_listener;
				await new Promise((resolve) => {
					clientV5.on(
						'message',
						(message_listener = (topic, payload) => {
							assert(expected_topics.includes(topic));
							let record = JSON.parse(payload);
							assert(record.name);
							if (++message_count == expected_topics.length) resolve();
						})
					);
					clientV5.publish(
						'SimpleRecord/44',
						JSON.stringify({
							name: 'This is a test 1',
						}),
						{
							retain: false,
							qos: 1,
						}
					);
					clientV5.publish(
						'SimpleRecord/sub/33',
						JSON.stringify({
							name: 'This is a test to a sub-topic',
						}),
						{
							retain: false,
							qos: 1,
						}
					);
					clientV5.publish(
						'SimpleRecord/sub/sub2/33',
						JSON.stringify({
							name: 'This is a test to a deeper sub-topic',
						}),
						{
							retain: false,
							qos: 1,
						}
					);

					clientV4.publish(
						'SimpleRecord/47',
						JSON.stringify({
							name: 'This is a test 2',
						}),
						{
							retain: true,
							qos: 1,
						}
					);

					clientV4.publish(
						'SimpleRecord/',
						JSON.stringify({
							name: 'This is a test to the generic table topic',
						}),
						{
							qos: 1,
						}
					);
				});
				clientV5.off('message', message_listener);
				await clientV5.unsubscribeAsync(subscription_topic);
			}
		};
	it('subscribe to single-level wildcard/full table', wildcardsTests());
	it('subscribe to multi-level wildcard/full table', async function () {
		await clientV5.subscribeAsync('SimpleRecord/#');
		let message_count = 0;
		let message_listener;
		await new Promise((resolve) => {
			clientV5.on(
				'message',
				(message_listener = (topic, payload) => {
					let record = JSON.parse(payload);
					assert(record.name);
					if (++message_count == 4) resolve();
				})
			);
			clientV5.publish(
				'SimpleRecord/44',
				JSON.stringify({
					name: 'This is a test 1',
				}),
				{
					retain: false,
					qos: 1,
				}
			);
			clientV5.publish(
				'SimpleRecord/sub/33',
				JSON.stringify({
					name: 'This is a test to a sub-topic', // should go to multi-level wildcard
				}),
				{
					retain: false,
					qos: 1,
				}
			);

			clientV4.publish(
				'SimpleRecord/47',
				JSON.stringify({
					name: 'This is a test 2',
				}),
				{
					retain: true,
					qos: 1,
				}
			);

			clientV4.publish(
				'SimpleRecord/',
				JSON.stringify({
					name: 'This is a test to the generic table topic',
				}),
				{
					qos: 1,
				}
			);
		});
		clientV5.off('message', message_listener);
		await clientV5.unsubscribeAsync('SimpleRecord/#');
	});
	it('subscribe to wildcards we do not support', async function () {
		await assert.rejects(clientV5.subscribeAsync('SimpleRecord/+test'), /Invalid topic/);
		const granted = await subscribeAllowingSubackError(clientV5, '+/SimpleRecord/test');
		assert.equal(granted[0].qos, 0x8f); // assert that the subscription was rejected
	});
	// Quarantined on lmdb only: hung silently to its 20s timeout on CI main (lmdb pass, Node 26)
	// with no server-side log output; not reproduced in 30 contended local runs. The rocksdb pass
	// keeps this durable-session coverage. Evidence, hypotheses, and the reinstatement path
	// (bounded per-step waits) are in https://github.com/HarperFast/harper/issues/2274.
	(process.env.HARPER_STORAGE_ENGINE === 'lmdb' ? it.skip : it)(
		'subscribe with QoS=1 and reconnect with non-clean session',
		async function () {
			this.timeout(60000);
			// this first connection is a tear down to remove any previous durable session with this id
			let client = await connectAsync(mqttUrl, {
				clean: true,
				clientId: 'test-client1',
				protocolVersion: 4,
			});
			await endDurableSession(client, 'test-client1');
			client = await connectAsync(mqttUrl, {
				clean: false,
				clientId: 'test-client1',
				protocolVersion: 4,
			});
			await client.subscribeAsync(['SimpleRecord/41', 'SimpleRecord/42'], { qos: 1 });
			await endDurableSession(client, 'test-client1');
			client = await connectAsync(mqttUrl, {
				clean: false,
				clientId: 'test-client1',
				protocolVersion: 4,
			});
			let onMessage;
			const messageReceived = new Promise((resolve, reject) => {
				onMessage = (topic, payload) => {
					try {
						JSON.parse(payload);
						resolve();
					} catch (error) {
						reject(error);
					}
				};
				client.once('message', onMessage);
			});
			const acknowledgementAbort = new AbortController();
			const acknowledged = waitForMqttSessionEvent(
				'acknowledged',
				'test-client1',
				undefined,
				undefined,
				acknowledgementAbort.signal
			);
			const deliverySettled = Promise.all([messageReceived, acknowledged]);
			deliverySettled.catch(() => undefined);
			let deliveryComplete = false;
			try {
				// Wait for the broker to finish processing (and durably persisting) our ack of this
				// message, not just for the client to have sent it — see `session.acknowledge()`.
				client.publish(
					'SimpleRecord/41',
					JSON.stringify({
						name: 'This is a test of durable session with subscriptions restarting',
					}),
					{
						qos: 1,
					}
				);
				await deliverySettled;
				deliveryComplete = true;
			} finally {
				acknowledgementAbort.abort();
				client.off('message', onMessage);
				const teardown = endDurableSession(client, 'test-client1');
				if (deliveryComplete) await teardown;
				else await teardown.catch(() => undefined);
			}
			await clientV5.publishAsync(
				'SimpleRecord/41',
				JSON.stringify({
					name: 'This is a test of publishing to a disconnected durable session',
				}),
				{
					qos: 1,
				}
			);
			await clientV5.publishAsync(
				'SimpleRecord/42',
				JSON.stringify({
					name: 'This is a test of publishing to a disconnected durable session 2',
				}),
				{
					qos: 1,
				}
			);
			await clientV5.publishAsync(
				'SimpleRecord/42',
				JSON.stringify({
					name: 'This is a test of publishing to a disconnected durable session 3',
				}),
				{
					qos: 1,
				}
			);
			let messages = [];
			client = await connectWithMessageListener(
				mqttUrl,
				{
					clean: false,
					clientId: 'test-client1',
					protocolVersion: 5,
					properties: {
						sessionExpiryInterval: 3600,
					},
				},
				(topic, message) => {
					messages.push(message.toString());
				}
			);
			await new Promise((resolve, reject) => {
				const interval = setInterval(() => {
					if (messages.length === 3) {
						clearInterval(interval);
						resolve();
					}
				}, 1);
				setTimeout(() => {
					clearInterval(interval);
					reject(
						new Error(
							`Expected 3 queued messages to be delivered to reconnected durable session, got ${messages.length}`
						)
					);
				}, 15000);
			});
			await delay(50);
			await client.endAsync();
			if (messages.length !== 3) console.error('Incorrect messages', { messages });
			assert(messages.length === 3);
		}
	);
	it('subscribe with QoS=2', async function () {
		// this first connection is a tear down to remove any previous durable session with this id
		let client = await connectAsync(mqttUrl, {
			clean: true,
			clientId: 'test-client1',
			protocolVersion: 4,
		});
		await client.end();
		await delay(10);
		client = await connectAsync(mqttUrl, {
			clean: false,
			clientId: 'test-client1',
			protocolVersion: 4,
		});
		await client.subscribeAsync('SimpleRecord/41', { qos: 2 });
		await new Promise((resolve) => {
			client.on('message', (topic, payload) => {
				JSON.parse(payload);
				resolve();
			});

			client.publish(
				'SimpleRecord/41',
				JSON.stringify({
					name: 'This is a test of a message with qos 2',
				}),
				{
					qos: 2,
				}
			);
		});
		client.end();
	});
	it('connection events', async function () {
		let events_received = [];
		server.mqtt.events.on('connection', (_a1, _a2) => {
			events_received.push('connection');
		});
		server.mqtt.events.on('connected', (_a1, _a2) => {
			events_received.push('connected');
		});
		server.mqtt.events.on('disconnected', (_a1, _a2) => {
			events_received.push('disconnected');
		});
		server.mqtt.events.on('error', (_a1, _a2) => {
			events_received.push('error');
		});
		let client = await connectAsync(mqttUrl, {
			clean: true,
			clientId: 'test-client1',
			protocolVersion: 4,
		});
		await subscribeAllowingSubackError(client, 'this does not exist', { qos: 1 });
		client.end();
		await new Promise((resolve) => {
			setTimeout(resolve, 20);
		});
		assert(events_received.includes('connection'));
		assert(events_received.includes('connected'));
		assert(events_received.includes('disconnected'));
		assert(events_received.includes('error'));
	});
	it('subscribe root with history', async function () {
		// this first connection is a tear down to remove any previous durable session with this id
		let client = await connectAsync(mqttUrl, {
			clean: true,
			clientId: 'test-client1',
			protocolVersion: 4,
		});
		let messages = [];
		client.on('message', (topic, payload) => {
			messages.push(topic, payload.length > 0 ? JSON.parse(payload) : 'deleted');
		});
		await client.subscribeAsync('FourPropWithHistory/#', { qos: 1 });
		await delay(300);

		const { FourPropWithHistory } = await import('../testApp/resources.js');
		assert.equal(messages.length, 20);
		assert.equal(FourPropWithHistory.acknowledgements, 10);
		await FourPropWithHistory.put('something new', { name: 'something new' });
		await delay(50);
		assert.equal(messages.length, 22);
		assert.equal(FourPropWithHistory.acknowledgements, 11);
		client.end();
	});
	// This requires https://github.com/HarperFast/harper/issues/147 to be re-enabled
	it.skip('subscribe sub-topic with history', async function () {
		// this first connection is a tear down to remove any previous durable session with this id
		const { FourPropWithHistory } = await import('../testApp/resources.js');
		tables.FourProp.acknowledgements = 0; // reset
		let client = await connectAsync(mqttUrl, {
			clean: true,
			clientId: 'test-client1',
			protocolVersion: 4,
		});
		let messages = [];
		client.on('message', (topic, payload) => {
			messages.push(topic, payload.length > 0 ? JSON.parse(payload) : 'deleted');
		});
		await client.subscribeAsync('FourPropWithHistory/12', { qos: 1 });
		await delay(300);
		assert.equal(messages.length, 4);
		assert.equal(FourPropWithHistory.acknowledgements, 2);
	});
	it('publish and receive blob data', async function () {
		const topic = `SimpleRecord/52`;
		const testString = 'this is a test of blobs'.repeat(1000);
		await clientV5.subscribeAsync(topic);
		clientV5.publish(topic, JSON.stringify({ name: 'testBlob', blobData: testString }), {
			qos: 1,
			retain: false,
		});

		await new Promise((resolve, reject) => {
			clientV5.once('message', function (topic, message) {
				try {
					let data = JSON.parse(message);
					// message is Buffer
					assert.equal(data.blobData, testString);
					resolve();
				} catch (error) {
					reject(error);
				}
			});
		});
	});

	it('socket listeners only opt out of reusePort on macOS (so every worker shares the port elsewhere)', function () {
		// server.socket() (onSocket in threadServer.js) is what the MQTT component uses to create
		// its TCP and TLS listeners. On every platform except macOS these listeners must share the
		// port via SO_REUSEPORT so all workers accept connections; macOS opts out because it does
		// not reliably support SO_REUSEPORT on these socket types. Stub process.platform so both
		// branches are exercised regardless of the host/CI OS, and cover both the TCP and TLS paths
		// since the guard has to be applied to each.
		const originalPlatform = process.platform;
		// Snapshot both registries by value so cleanup restores them exactly — dropping keys these
		// calls add (incl. any UDS-mirror entry) and undoing any array append setPortServerMap()
		// would make on a port-key collision. SERVERS is a plain object; portServer is a Map of
		// port -> server[], so deep-copy each array.
		const preexistingServers = { ...SERVERS };
		const preexistingPortServer = new Map([...portServer.entries()].map(([key, servers]) => [key, [...servers]]));
		const makeListener = (platform, options) => {
			Object.defineProperty(process, 'platform', { value: platform, configurable: true });
			return global.server.socket(() => {}, options);
		};
		try {
			const linuxTcp = makeListener('linux', { port: 21883 });
			assert.equal(!!linuxTcp.noReusePort, false, 'TCP should share the port on Linux');
			assert.equal(linuxTcp.dedicatedListener, true, 'TCP listener should be marked worker-owned/dedicated');
			assert.equal(
				makeListener('darwin', { port: 21884 }).noReusePort,
				true,
				'TCP should opt out of reusePort on macOS'
			);
			const linuxTls = makeListener('linux', { securePort: 28883 });
			assert.equal(!!linuxTls.noReusePort, false, 'TLS should share the port on Linux');
			assert.equal(linuxTls.dedicatedListener, true, 'TLS listener should be marked worker-owned/dedicated');
			assert.equal(
				makeListener('darwin', { securePort: 28884 }).noReusePort,
				true,
				'TLS should opt out of reusePort on macOS'
			);
		} finally {
			Object.defineProperty(process, 'platform', { value: originalPlatform, configurable: true });
			// These listeners were never bound (no listen()); restore both registries to their exact
			// pre-test state so nothing leaks into other tests.
			for (const key of Object.keys(SERVERS)) delete SERVERS[key];
			Object.assign(SERVERS, preexistingServers);
			portServer.clear();
			for (const [key, servers] of preexistingPortServer) portServer.set(key, servers);
		}
	});

	it('installs the ws handler on a uWS-served UDS mirror config', async function () {
		// The uWS mirror (http.domainSocketServer's default) is served from uwsServeConfigs, not a Node http.Server;
		// server.ws() must install its wsHandler (and maxPayload) on that mirror config too.
		const { uwsUsable } = await import('#src/server/serverHelpers/uwsServer');
		const { isBun } = await import('#src/server/serverHelpers/Request');
		// without Harper's native addon, on Windows and under Bun the mirror is not uWS
		if (!uwsUsable() || isBun || process.platform === 'win32') this.skip();
		const { uwsServeConfigs } = await import('#src/server/http');
		const preexistingServers = { ...SERVERS };
		const preexistingPortServer = new Map([...portServer.entries()].map(([key, servers]) => [key, [...servers]]));
		const preexistingUds = env_get('tls_unixDomainSockets');
		setProperty('tls_unixDomainSockets', true);
		const preexistingDomainSocketServer = env_get('http_domainSocketServer');
		setProperty('http_domainSocketServer', 'uws');
		const preexistingCfgs = new Set(Object.keys(uwsServeConfigs));
		try {
			global.server.ws(() => {}, { securePort: 28887, maxPayload: 12345 });
			const mirrorCfgKey = Object.keys(uwsServeConfigs).find(
				(key) => key.endsWith('.sock') && !preexistingCfgs.has(key)
			);
			assert.ok(mirrorCfgKey, 'securePort ws listener should create a uWS UDS mirror config');
			assert.strictEqual(
				typeof uwsServeConfigs[mirrorCfgKey].wsHandler,
				'function',
				'mirror config must get the wsHandler'
			);
			assert.strictEqual(uwsServeConfigs[mirrorCfgKey].wsMaxPayload, 12345, 'mirror config must carry maxPayload');
		} finally {
			setProperty('http_domainSocketServer', preexistingDomainSocketServer);
			setProperty('tls_unixDomainSockets', preexistingUds);
			for (const key of Object.keys(uwsServeConfigs)) if (!preexistingCfgs.has(key)) delete uwsServeConfigs[key];
			for (const key of Object.keys(SERVERS)) delete SERVERS[key];
			Object.assign(SERVERS, preexistingServers);
			portServer.clear();
			for (const [key, servers] of preexistingPortServer) portServer.set(key, servers);
		}
	});

	it('wires WebSocket upgrade handling onto the UDS mirror (WS died with a zero-byte close there)', async function () {
		// server.ws() attaches the upgrade dispatch to the port-keyed server; the UDS mirror is a
		// separate http.Server and historically got no 'upgrade' listener, so Node destroyed WS
		// handshakes on it silently. Exercise a real handshake + echo through the mirror socket,
		// PROXY header included, exactly as a fronting proxy sends it.
		const { unlinkSync } = await import('node:fs');
		const { connect: netConnect } = await import('node:net');
		const { randomBytes } = await import('node:crypto');
		const { tmpdir } = await import('node:os');
		const { join } = await import('node:path');
		const preexistingServers = { ...SERVERS };
		const preexistingPortServer = new Map([...portServer.entries()].map(([key, servers]) => [key, [...servers]]));
		const preexistingUds = env_get('tls_unixDomainSockets');
		setProperty('tls_unixDomainSockets', true);
		// this test inspects the Node mirror, which the default (uws) does not create
		const preexistingDomainSocketServer = env_get('http_domainSocketServer');
		setProperty('http_domainSocketServer', 'node');
		// Short path — sun_path is limited to ~104 bytes on macOS
		const sockPath = join(tmpdir(), `hdb-ws-mirror-${process.pid}.sock`);
		let mirror;
		let client;
		try {
			global.server.ws((ws) => ws.on('message', (message) => ws.send(`echo:${message}`)), { securePort: 28886 });
			const udsMirrorKey = Object.keys(SERVERS).find((key) => key.endsWith('.sock') && !preexistingServers[key]);
			assert.ok(udsMirrorKey, 'securePort ws listener should create a UDS mirror when tls_unixDomainSockets is on');
			mirror = SERVERS[udsMirrorKey];
			assert.strictEqual(mirror.listenerCount('upgrade'), 1, 'the UDS mirror must dispatch upgrade requests');

			try {
				unlinkSync(sockPath);
			} catch {}
			await new Promise((resolve, reject) => {
				mirror.once('error', reject);
				mirror.listen(sockPath, resolve);
			});

			client = netConnect(sockPath);
			const key = randomBytes(16).toString('base64');
			const status = await new Promise((resolve, reject) => {
				let data = Buffer.alloc(0);
				client.on('connect', () => {
					client.write('PROXY TCP4 1.2.3.4 5.6.7.8 1111 2222\r\n');
					client.write(
						`GET / HTTP/1.1\r\nHost: localhost\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n` +
							`Sec-WebSocket-Version: 13\r\nSec-WebSocket-Key: ${key}\r\n\r\n`
					);
				});
				client.on('data', function onHandshake(chunk) {
					data = Buffer.concat([data, chunk]);
					if (data.includes('\r\n\r\n')) {
						client.removeListener('data', onHandshake);
						resolve(data.toString().split('\r\n')[0]);
					}
				});
				client.on('error', reject);
				client.on('close', () => reject(new Error('connection closed before handshake response')));
				setTimeout(() => reject(new Error('no handshake response')), 3000).unref();
			});
			assert.strictEqual(status, 'HTTP/1.1 101 Switching Protocols');

			// Post-upgrade data must flow both ways through the proxy-protocol handoff
			const echoed = new Promise((resolve, reject) => {
				let frame = Buffer.alloc(0);
				client.on('data', (chunk) => {
					frame = Buffer.concat([frame, chunk]);
					const length = frame[1] & 0x7f;
					if (frame.length >= 2 + length) resolve(frame.subarray(2, 2 + length).toString());
				});
				setTimeout(() => reject(new Error('no echo received')), 3000).unref();
			});
			const payload = Buffer.from('hi');
			const mask = randomBytes(4);
			const masked = Buffer.from(payload.map((byte, i) => byte ^ mask[i % 4]));
			client.write(Buffer.concat([Buffer.from([0x81, 0x80 | payload.length]), mask, masked]));
			assert.strictEqual(await echoed, 'echo:hi');
		} finally {
			client?.destroy();
			setProperty('http_domainSocketServer', preexistingDomainSocketServer);
			setProperty('tls_unixDomainSockets', preexistingUds);
			if (mirror?.listening) await new Promise((resolve) => mirror.close(resolve));
			try {
				unlinkSync(sockPath);
			} catch {}
			for (const key of Object.keys(SERVERS)) delete SERVERS[key];
			Object.assign(SERVERS, preexistingServers);
			portServer.clear();
			for (const [key, servers] of preexistingPortServer) portServer.set(key, servers);
		}
	});

	it('socket listeners actually apply noDelay/keepAlive socket options', function () {
		// net.createServer(listener, options) silently ignores the options object — options must be
		// the first argument. Assert the servers onSocket creates carry the socket options, so an
		// arg-order regression fails here. Node stores keepAliveInitialDelay in whole seconds
		// (~~(ms / 1000)), so the configured 600_000 ms surfaces as 600; the old value of 600 ms
		// floored to 0 and never yielded the intended 10-minute delay.
		const preexistingServers = { ...SERVERS };
		const preexistingPortServer = new Map([...portServer.entries()].map(([key, servers]) => [key, [...servers]]));
		const preexistingUds = env_get('tls_unixDomainSockets');
		// Enable the UDS mirror so the securePort call exercises that third createSocketServer site too
		setProperty('tls_unixDomainSockets', true);
		try {
			const assertSocketOptions = (server, label) => {
				assert.equal(server.noDelay, true, `${label} should disable Nagle`);
				assert.equal(server.keepAlive, true, `${label} should enable TCP keep-alive`);
				assert.equal(server.keepAliveInitialDelay, 600, `${label} keep-alive initial delay should be 10 minutes`);
			};
			assertSocketOptions(
				global.server.socket(() => {}, { port: 21885 }),
				'TCP listener'
			);
			assertSocketOptions(
				global.server.socket(() => {}, { securePort: 28885 }),
				'TLS listener'
			);
			const udsMirrorKey = Object.keys(SERVERS).find((key) => key.endsWith('.sock') && !preexistingServers[key]);
			assert.ok(udsMirrorKey, 'securePort listener should create a UDS mirror when tls_unixDomainSockets is on');
			assertSocketOptions(SERVERS[udsMirrorKey], 'UDS mirror listener');
		} finally {
			setProperty('tls_unixDomainSockets', preexistingUds);
			// These listeners were never bound (no listen()); restore both registries to their exact
			// pre-test state so nothing leaks into other tests.
			for (const key of Object.keys(SERVERS)) delete SERVERS[key];
			Object.assign(SERVERS, preexistingServers);
			portServer.clear();
			for (const [key, servers] of preexistingPortServer) portServer.set(key, servers);
		}
	});

	it('secure-port UDS metadata carries the certificates when the same socket() call also registers a plain TCP port', async function () {
		// Regression for #1998's surviving symptom: MQTT registers `{ port, securePort }` in ONE
		// server.socket() call. onSocket built the TLS server into the function-scoped `socketServer`
		// binding, the metadata-write closure captured that binding, and the plain-TCP branch then
		// reassigned it to the port-only server — so every secure-port metadata write read
		// `secureContexts` off the TCP server (undefined) and published an EMPTY `certificates:`
		// list. A fronting SNI proxy (Symphony on 8883) then served the node certificate for every
		// custom-domain SNI, fleet-wide, deterministically. The selector itself was always healthy,
		// which is why selector-level tests (which drive createTLSSelector with a pseudo-server and
		// never go through onSocket with both ports) missed it four review rounds in a row — this
		// test goes through the real wiring and asserts the artifact a proxy actually consumes.
		this.timeout(10000);
		const { existsSync, readFileSync: readFile, readdirSync, unlinkSync, writeFileSync } = await import('node:fs');
		const { join } = await import('node:path');
		const { recordUdsBindSuccess } = await import('#src/server/http');
		const preexistingServers = { ...SERVERS };
		const preexistingPortServer = new Map([...portServer.entries()].map(([key, servers]) => [key, [...servers]]));
		const preexistingUds = env_get('tls_unixDomainSockets');
		setProperty('tls_unixDomainSockets', true);
		const securePort = 28888; // unique: an earlier test leaves a 28887 mirror registered
		const socketsDir = join(environmentManager.getHdbBasePath(), 'sockets');
		try {
			// Clear any yaml a crashed prior run left behind — a stale populated file would false-pass
			// the poll below even if the current write regressed.
			if (existsSync(socketsDir)) {
				for (const name of readdirSync(socketsDir).filter((n) => n.includes(`-${securePort}.`))) {
					try {
						unlinkSync(join(socketsDir, name));
					} catch {}
				}
			}
			// Note: like the sibling socket tests above, this leaves the selector's liveReload
			// registration in keys.ts's module-global rebuild set — onSocket exposes no teardown.
			global.server.socket(() => {}, { port: 21888, securePort });
			// A mirror publishes its yaml only once its own bind is recorded (harper#4436). This registration
			// comes after startup's listen, so a plain file stands in for the bind: ownership is its inode.
			const mirrorKey = Object.keys(SERVERS).find(
				(key) => key.endsWith(`-${securePort}.sock`) && !preexistingServers[key]
			);
			assert.ok(mirrorKey, `securePort ${securePort} should create a UDS mirror when tls_unixDomainSockets is on`);
			writeFileSync(mirrorKey, '');
			recordUdsBindSuccess(mirrorKey);
			// The yaml is written once the TLS selector's `.ready` resolves (or on a later rebuild);
			// poll for a yaml for our securePort that actually carries certificates.
			const deadline = Date.now() + 8000;
			let yamlPath;
			let content = '';
			while (Date.now() < deadline) {
				const candidates = existsSync(socketsDir)
					? readdirSync(socketsDir).filter((name) => name.endsWith(`-${securePort}.yaml`))
					: [];
				if (candidates.length > 0) {
					yamlPath = join(socketsDir, candidates[0]);
					content = readFile(yamlPath, 'utf8');
					if (content.includes('BEGIN CERTIFICATE')) break;
				}
				await delay(100);
			}
			assert.ok(yamlPath, `a <worker>-${securePort}.yaml should be written to ${socketsDir}`);
			assert.ok(
				content.includes('BEGIN CERTIFICATE'),
				'the secure-port UDS metadata must carry the certificate list even when the same socket() call ' +
					'also registered a plain TCP port — an empty `certificates:` list here is exactly what makes an ' +
					`SNI-routing proxy fall back to the node certificate (got:\n${content.slice(0, 200)})`
			);
		} finally {
			setProperty('tls_unixDomainSockets', preexistingUds);
			// Close the servers this call created (TLS 28888, TCP 21888, and the UDS mirror) before
			// dropping them from the registry, so they can't exert timing pressure on later tests in
			// this mocha process even if something bound them.
			for (const key of Object.keys(SERVERS)) {
				if (preexistingServers[key]) continue;
				try {
					SERVERS[key]?.close?.(() => {});
				} catch {}
			}
			for (const name of existsSync(socketsDir)
				? readdirSync(socketsDir).filter((n) => n.includes(`-${securePort}.`))
				: []) {
				try {
					unlinkSync(join(socketsDir, name));
				} catch {}
			}
			for (const key of Object.keys(SERVERS)) delete SERVERS[key];
			Object.assign(SERVERS, preexistingServers);
			portServer.clear();
			for (const [key, servers] of preexistingPortServer) portServer.set(key, servers);
		}
	});

	after(() => {
		clientV4?.end();
		clientV5?.end();
	});
});
function delay(ms) {
	return new Promise((resolve) => setTimeout(resolve, ms));
}
