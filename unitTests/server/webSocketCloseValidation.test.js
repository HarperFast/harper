'use strict';

require('../testUtils.js').preTestPrep();
const assert = require('node:assert');
const net = require('node:net');
const { once } = require('node:events');
const { WebSocket } = require('ws');
const { httpServer, uwsServeConfigs } = require('#src/server/http');
const { server: serverRegistry } = require('#src/server/Server');
const { createUwsServer, UwsWebSocket } = require('#src/server/serverHelpers/uwsServer');

let uwsAvailable = true;
try {
	require('#src/native/lib/addon').loadAddon();
} catch {
	uwsAvailable = false;
}

async function getFreeTcpPort() {
	const reservation = net.createServer();
	reservation.listen(0, '127.0.0.1');
	await once(reservation, 'listening');
	const { port } = reservation.address();
	await new Promise((resolve) => reservation.close(resolve));
	return port;
}

const INVALID_CODE_CASES = [
	['reserved 1004', 1004],
	['reserved 1005', 1005],
	['reserved 1006', 1006],
	['reserved 1015', 1015],
	['below 1000 (-1)', -1],
	['below 1000 (0)', 0],
	['below 1000 (999)', 999],
	['unassigned 1016', 1016],
	['unassigned 2000', 2000],
	['unassigned 2999', 2999],
	['above 4999 (5000)', 5000],
	['above 4999 (65535)', 65535],
	['above 4999 (70000)', 70000],
	['NaN', Number.NaN],
	['string code', '1000'],
	['null code', null],
];

const OVERSIZED_REASON_CASES = [
	['124-byte ASCII string', 'a'.repeat(124)],
	['multi-byte 2-byte UTF-8 over 123 bytes (62 chars = 124 bytes)', 'é'.repeat(62)],
	['multi-byte 4-byte UTF-8 over 123 bytes (31 code points = 124 bytes)', '😀'.repeat(31)],
	['124-byte Uint8Array', new Uint8Array(124).fill(0x61)],
	['124-byte Buffer', Buffer.alloc(124, 0x61)],
];

// Non-string, non-Uint8Array objects that both `ws` and `UwsWebSocket` reject with TypeError.
const INVALID_REASON_TYPE_PARITY_CASES = [
	['object with length', { length: 1 }],
	['array', ['bad']],
	['Uint16Array', new Uint16Array(2)],
	['null', null],
	['boxed String object', new String('boxed')],
];

const VALID_CLOSE_CASES = [
	['no arguments', [], 1005, ''],
	['code only (1000)', [1000], 1000, ''],
	['code 1000 with ASCII reason', [1000, 'goodbye'], 1000, 'goodbye'],
	['exact 123-byte ASCII reason', [1000, 'a'.repeat(123)], 1000, 'a'.repeat(123)],
	['exact 123-byte multi-byte UTF-8 reason', [1000, `${'é'.repeat(61)}a`], 1000, `${'é'.repeat(61)}a`],
	['Buffer reason', [1000, Buffer.from('buf-reason')], 1000, 'buf-reason'],
	['Uint8Array reason', [1000, new Uint8Array([98, 121, 101])], 1000, 'bye'],
	['Uint8Array subarray with non-zero byteOffset', [1000, Buffer.from('xxbyeyy').subarray(2, 5)], 1000, 'bye'],
	['boundary code 1001', [1001, 'going away'], 1001, 'going away'],
	['boundary code 1003', [1003], 1003, ''],
	['boundary code 1007', [1007, 'bad data'], 1007, 'bad data'],
	['boundary code 1014', [1014, 'bad gateway'], 1014, 'bad gateway'],
	['boundary code 3000', [3000, 'lib'], 3000, 'lib'],
	['boundary code 4999', [4999, 'private'], 4999, 'private'],
];

async function startBackendServer(backend, onConnection) {
	const port = await getFreeTcpPort();
	const key = `127.0.0.1:${port}`;
	const previousUws = process.env.HARPER_UWS_HTTP;
	if (backend === 'HARPER_UWS_HTTP=1') process.env.HARPER_UWS_HTTP = '1';
	else delete process.env.HARPER_UWS_HTTP;

	let httpSrv;
	try {
		[httpSrv] = httpServer(() => ({ status: 200, body: 'ok' }), { port: key, name: `wsCloseParity-${port}` });
		serverRegistry.ws((ws, request) => onConnection(ws, request), { port: key, name: `wsCloseParity-${port}` });
	} finally {
		if (previousUws === undefined) delete process.env.HARPER_UWS_HTTP;
		else process.env.HARPER_UWS_HTTP = previousUws;
	}

	if (backend === 'HARPER_UWS_HTTP=1') {
		assert.strictEqual(httpSrv.uws, true, 'HARPER_UWS_HTTP=1 should select the uWS backend');
		const uwsServer = await createUwsServer(uwsServeConfigs[key]);
		return {
			port,
			close: () => uwsServer.close(),
		};
	}

	assert.notStrictEqual(httpSrv.uws, true, 'Node backend should not use uWS');
	await new Promise((resolve, reject) => {
		httpSrv.once('error', reject);
		httpSrv.listen(port, '127.0.0.1', resolve);
	});
	return {
		port,
		close: () => new Promise((resolve) => httpSrv.close(() => resolve())),
	};
}

describe('WebSocket.close() validation parity (Node ws vs HARPER_UWS_HTTP=1)', function () {
	this.timeout(15000);

	for (const backend of ['Node ws', 'HARPER_UWS_HTTP=1']) {
		const suiteFn = backend === 'HARPER_UWS_HTTP=1' && !uwsAvailable ? describe.skip : describe;

		suiteFn(backend, function () {
			let running;
			let activeHandler;

			before(async function () {
				running = await startBackendServer(backend, (ws, request) => {
					activeHandler?.(ws, request);
				});
			});

			after(async function () {
				if (running) await running.close();
			});

			async function runInvalidCloseCase(args, expectedErrorClass) {
				let caught;
				let readyStateAfterThrow;
				activeHandler = (ws) => {
					ws.on('message', (data) => {
						const text = data.toString();
						if (text === 'try-close') {
							try {
								ws.close(...args);
							} catch (error) {
								caught = error;
							}
							readyStateAfterThrow = ws.readyState;
							ws.send('still-open');
						} else if (text === 'echo-check') {
							ws.send('echo-ok');
						} else if (text === 'finish') {
							ws.close(1000, 'clean-finish');
						}
					});
				};

				const client = new WebSocket(`ws://127.0.0.1:${running.port}/`);
				client.on('error', () => {});
				const deadline = AbortSignal.timeout(5000);
				try {
					await once(client, 'open', { signal: deadline });
					let prematureClose = false;
					const closePromise = once(client, 'close', { signal: deadline }).then(([code, reason]) => ({
						code,
						reason: reason.toString(),
					}));
					closePromise.catch(() => {});
					client.once('close', () => {
						prematureClose = true;
					});

					const waitForMessage = () =>
						Promise.race([
							once(client, 'message', { signal: deadline }).then(([msg]) => msg.toString()),
							closePromise.then(({ code, reason }) => {
								throw new Error(`socket closed prematurely (code=${code}, reason=${JSON.stringify(reason)})`);
							}),
						]);

					client.send('try-close');
					const firstReply = await waitForMessage();
					assert.strictEqual(firstReply, 'still-open');
					assert.strictEqual(prematureClose, false, 'no close frame should be sent when close() throws');
					assert.ok(caught instanceof expectedErrorClass, `expected ${expectedErrorClass.name}, got ${caught}`);
					assert.strictEqual(readyStateAfterThrow, 1, 'socket must remain OPEN (readyState=1) after invalid close()');

					client.send('echo-check');
					const secondReply = await waitForMessage();
					assert.strictEqual(secondReply, 'echo-ok');

					client.send('finish');
					const closed = await closePromise;
					assert.deepStrictEqual(closed, { code: 1000, reason: 'clean-finish' });
				} finally {
					client.terminate();
				}
			}

			for (const [label, code] of INVALID_CODE_CASES) {
				it(`rejects invalid close code (${label}) with TypeError and leaves socket open`, async function () {
					await runInvalidCloseCase([code], TypeError);
				});
			}

			for (const [label, reason] of OVERSIZED_REASON_CASES) {
				it(`rejects oversized close reason (${label}) with RangeError and leaves socket open`, async function () {
					await runInvalidCloseCase([1000, reason], RangeError);
				});
			}

			for (const [label, reason] of INVALID_REASON_TYPE_PARITY_CASES) {
				it(`rejects non-string/non-Uint8Array close reason (${label}) with TypeError and leaves socket open`, async function () {
					await runInvalidCloseCase([1000, reason], TypeError);
				});
			}

			for (const [label, args, expectedCode, expectedReason] of VALID_CLOSE_CASES) {
				it(`sends valid close frame (${label})`, async function () {
					activeHandler = (ws) => {
						ws.on('message', () => {
							ws.close(...args);
						});
					};

					const client = new WebSocket(`ws://127.0.0.1:${running.port}/`);
					client.on('error', () => {});
					const deadline = AbortSignal.timeout(5000);
					try {
						await once(client, 'open', { signal: deadline });
						const closePromise = once(client, 'close', { signal: deadline }).then(([code, reason]) => ({
							code,
							reason: reason.toString(),
						}));
						client.send('close-now');
						const closed = await closePromise;
						assert.deepStrictEqual(closed, { code: expectedCode, reason: expectedReason });
					} finally {
						client.terminate();
					}
				});
			}

			if (backend === 'HARPER_UWS_HTTP=1') {
				for (const [label, args] of [
					['empty object reason', [1000, {}]],
					['plain object reason', [1000, { foo: 'bar' }]],
					['numeric reason', [1000, 123]],
					['ArrayBuffer reason', [1000, new ArrayBuffer(4)]],
					['fractional close code', [1000.5]],
				]) {
					it(`rejects ${label} with TypeError on uWS and leaves socket open`, async function () {
						await runInvalidCloseCase(args, TypeError);
					});
				}
			}
		});
	}

	describe('UwsWebSocket zombie-socket guard', function () {
		it('rethrows a plain Error from raw.end() without setting readyState to CLOSED', function () {
			let sent = 0;
			let shouldThrow = true;
			const encodingError = new Error('Text and data can only be passed by String, ArrayBuffer or ArrayBufferView.');
			const fakeRaw = {
				end() {
					if (shouldThrow) throw encodingError;
				},
				send() {
					sent++;
					return 1;
				},
				getBufferedAmount() {
					return 0;
				},
			};

			const ws = new UwsWebSocket(fakeRaw);
			assert.throws(
				() => ws.close(1000, 'ok'),
				(error) => error === encodingError
			);
			assert.strictEqual(ws.readyState, 1, 'socket must stay OPEN when raw.end() fails without closing');

			ws.send('still-alive');
			assert.strictEqual(sent, 1, 'socket must remain usable for send() after failed close()');

			shouldThrow = false;
			ws.close(1000, 'ok');
			assert.strictEqual(ws.readyState, 3);
		});

		for (const [label, closedError] of [
			[
				'ERR_UWS_WEBSOCKET_CLOSED code',
				Object.assign(new Error('Invalid access of closed uWS.WebSocket/SSLWebSocket.'), {
					code: 'ERR_UWS_WEBSOCKET_CLOSED',
				}),
			],
			['closed socket message', new Error('Invalid access of closed uWS.WebSocket/SSLWebSocket.')],
		]) {
			it(`treats an already-closed socket error (${label}) as closed`, function () {
				const fakeRaw = {
					end() {
						throw closedError;
					},
					getBufferedAmount() {
						return 0;
					},
				};

				const ws = new UwsWebSocket(fakeRaw);
				ws.close(1000, 'bye');
				assert.strictEqual(ws.readyState, 3);
			});
		}
	});
});
