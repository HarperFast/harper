'use strict';

require('../testUtils.js').preTestPrep();
const assert = require('node:assert');
const { request } = require('node:http');
const { connect, createServer } = require('node:net');
const { gunzipSync } = require('node:zlib');
const env = require('#src/utility/environment/environmentManager');
const { CONFIG_PARAMS } = require('#src/utility/hdbTerms');
const {
	acceptsGzip,
	createMetricsListener,
	startMetricsListener,
	MAX_CONCURRENT_SCRAPES,
} = require('#src/server/metricsListener');
const { waitFor } = require('../waitFor.js');

const OPEN = 'application/openmetrics-text; version=1.0.0';
const PLAIN = 'text/plain; version=0.0.4';

function listen(server) {
	return new Promise((resolve, reject) => {
		server.once('error', reject);
		server.listen(0, '127.0.0.1', () => {
			server.off('error', reject);
			resolve(server.address().port);
		});
	});
}

function close(server) {
	return new Promise((resolve) => {
		server.close(() => resolve());
		server.closeAllConnections();
	});
}

function send(port, { method = 'GET', path = '/metrics', headers = {}, body } = {}) {
	return new Promise((resolve, reject) => {
		const req = request({ host: '127.0.0.1', port, method, path, headers, agent: false }, (res) => {
			const chunks = [];
			res.on('data', (chunk) => chunks.push(chunk));
			res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
			res.on('error', reject);
		});
		req.on('error', reject);
		req.end(body);
	});
}

// Lets a request that fails while a test is still waiting reject without an unhandled rejection; the test awaits it later.
function observed(request) {
	request.catch(() => {});
	return request;
}

function exchange(port, raw) {
	return new Promise((resolve, reject) => {
		const socket = connect(port, '127.0.0.1', () => socket.write(raw));
		let received = '';
		socket.setEncoding('latin1');
		socket.on('data', (chunk) => (received += chunk));
		socket.on('close', () => resolve(received));
		socket.on('error', reject);
	});
}

async function freePort() {
	const probe = createServer();
	const port = await listen(probe);
	await new Promise((resolve) => probe.close(resolve));
	return port;
}

function recordingScrape() {
	const calls = [];
	return {
		calls,
		scrape(...args) {
			calls.push(args);
			const lines =
				args[0] === 'openmetrics' ? ['# TYPE harper_a counter\n', 'harper_a_total 1\n', '# EOF\n'] : ['a 1\n'];
			return (async function* () {
				yield* lines;
			})();
		},
	};
}

function heldScrape() {
	const held = [];
	return {
		held,
		scrape() {
			let release;
			const gate = new Promise((resolve) => (release = resolve));
			const state = { release, returned: false, nextCalls: 0 };
			held.push(state);
			let sent = false;
			return {
				[Symbol.asyncIterator]: () => ({
					async next() {
						state.nextCalls++;
						if (!sent) {
							sent = true;
							return { done: false, value: '# HELP harper_a a\n' };
						}
						await gate;
						return { done: true, value: undefined };
					},
					async return() {
						state.returned = true;
						return { done: true, value: undefined };
					},
				}),
			};
		},
	};
}

function endlessScrape() {
	const state = { returned: 0, nextCalls: 0 };
	return {
		state,
		scrape() {
			return {
				[Symbol.asyncIterator]: () => ({
					async next() {
						state.nextCalls++;
						await new Promise((resolve) => setImmediate(resolve));
						return { done: false, value: 'x'.repeat(65536) + '\n' };
					},
					async return() {
						state.returned++;
						return { done: true, value: undefined };
					},
				}),
			};
		},
	};
}

describe('metrics listener', function () {
	this.timeout(15000);

	describe('responses', () => {
		const source = recordingScrape();
		const server = createMetricsListener({ scrape: source.scrape });
		let port;
		before(async () => (port = await listen(server)));
		after(() => close(server));
		beforeEach(() => (source.calls.length = 0));

		it('serves both formats by Accept with the operations route headers', async () => {
			const open = await send(port, { headers: { accept: OPEN } });
			assert.strictEqual(open.status, 200);
			assert.strictEqual(open.headers['content-type'], OPEN + '; charset=utf-8');
			assert.strictEqual(open.headers['vary'], 'Accept');
			assert.strictEqual(open.headers['cache-control'], 'no-store');
			assert.strictEqual(open.headers['content-encoding'], undefined);
			assert.strictEqual(open.body.toString(), '# TYPE harper_a counter\nharper_a_total 1\n# EOF\n');
			const plain = await send(port, { path: '/metrics?ignored=1', headers: { accept: PLAIN } });
			assert.strictEqual(plain.status, 200);
			assert.strictEqual(plain.headers['content-type'], PLAIN + '; charset=utf-8');
			assert.strictEqual(plain.body.toString(), 'a 1\n');
			assert.deepStrictEqual(source.calls, [['openmetrics'], ['prometheus']]);
		});

		it('answers wrong credentials exactly as it answers none, and passes the scrape nothing but the format', async () => {
			const none = await send(port);
			const wrong = await send(port, {
				headers: {
					authorization: 'Basic ' + Buffer.from('nobody:wrong').toString('base64'),
					cookie: 'hdb-session=forged',
				},
			});
			assert.strictEqual(none.status, 200);
			assert.strictEqual(wrong.status, 200);
			assert.deepStrictEqual(wrong.body, none.body);
			assert.deepStrictEqual(source.calls, [['openmetrics'], ['openmetrics']]);
		});

		it('gzips for a client that accepts it', async () => {
			const response = await send(port, { headers: { 'accept': OPEN, 'accept-encoding': 'br;q=1, gzip;q=0.5' } });
			assert.strictEqual(response.status, 200);
			assert.strictEqual(response.headers['content-encoding'], 'gzip');
			assert.strictEqual(response.headers['vary'], 'Accept, accept-encoding');
			assert.strictEqual(gunzipSync(response.body).toString(), '# TYPE harper_a counter\nharper_a_total 1\n# EOF\n');
		});

		it('answers HEAD with the GET headers without starting a scrape', async () => {
			const response = await send(port, { method: 'HEAD', headers: { accept: PLAIN } });
			assert.strictEqual(response.status, 200);
			assert.strictEqual(response.headers['content-type'], PLAIN + '; charset=utf-8');
			assert.strictEqual(response.body.length, 0);
			assert.strictEqual(source.calls.length, 0);
		});

		it('refuses an unsupported format with 406 and no body', async () => {
			const response = await send(port, { headers: { accept: 'application/json' } });
			assert.strictEqual(response.status, 406);
			assert.strictEqual(response.headers['vary'], 'Accept');
			assert.strictEqual(response.body.length, 0);
			assert.strictEqual(source.calls.length, 0);
		});

		it('serves nothing but the scrape path, with empty bodies', async () => {
			for (const path of ['/', '/metrics/', '/Metrics', '/MetricsProbe/', '/metrics/../metrics', '/health']) {
				const response = await send(port, { path });
				assert.strictEqual(response.status, 404, path);
				assert.strictEqual(response.body.length, 0, path);
			}
			for (const method of ['POST', 'PUT', 'DELETE', 'OPTIONS', 'PATCH']) {
				const response = await send(port, { method });
				assert.strictEqual(response.status, 405, method);
				assert.strictEqual(response.headers['allow'], 'GET, HEAD');
				assert.strictEqual(response.body.length, 0, method);
			}
			assert.strictEqual(source.calls.length, 0);
		});

		it('closes rather than reads a request body', async () => {
			const operation = JSON.stringify({ operation: 'describe_all' });
			// Raw sockets, since Node's client would ask for Connection: close itself.
			const post = await exchange(
				port,
				`POST / HTTP/1.1\r\nHost: m\r\nContent-Type: application/json\r\nContent-Length: ${operation.length}\r\n\r\n${operation}`
			);
			assert.match(post, /^HTTP\/1\.1 404 /);
			assert.match(post, /\r\nConnection: close\r\n/i);
			assert.match(post, /\r\n\r\n$/);
			const get = await exchange(port, 'GET /metrics HTTP/1.1\r\nHost: m\r\nContent-Length: 4\r\n\r\nbody');
			assert.match(get, /^HTTP\/1\.1 413 /);
			assert.match(get, /\r\nConnection: close\r\n/i);
			const chunked = await exchange(
				port,
				'GET /metrics HTTP/1.1\r\nHost: m\r\nTransfer-Encoding: chunked\r\n\r\n4\r\nbody\r\n0\r\n\r\n'
			);
			assert.match(chunked, /^HTTP\/1\.1 413 /);
			const expecting = await exchange(
				port,
				'GET /metrics HTTP/1.1\r\nHost: m\r\nContent-Length: 4\r\nExpect: 100-continue\r\n\r\n'
			);
			assert.match(expecting, /^HTTP\/1\.1 413 /, 'no interim 100 Continue invites the body');
			assert.strictEqual(source.calls.length, 0);
			const zero = await send(port, { headers: { 'content-length': '00' } });
			assert.strictEqual(zero.status, 200);
		});
	});

	describe('accept-encoding', () => {
		it('takes gzip only when the client gives it a nonzero weight', () => {
			for (const header of [
				'gzip',
				'GZIP',
				'x-gzip',
				'*',
				'deflate, gzip;q=0.5',
				'gzip;q=0, gzip;q=1',
				'gzip;q=0.5, gzip;q=bad',
				'*, *;q=0',
			])
				assert.strictEqual(acceptsGzip(header), true, header);
			for (const header of [
				undefined,
				'',
				'br',
				'identity',
				'gzip;q=0',
				'gzip;q=0, *',
				'*;q=0',
				'gzip;q=bad',
				'gzip;q=2',
			])
				assert.strictEqual(acceptsGzip(header), false, String(header));
		});
	});

	describe('bounds', () => {
		it(`refuses a scrape beyond ${MAX_CONCURRENT_SCRAPES} with 503 and recovers when one ends`, async () => {
			const source = heldScrape();
			const server = createMetricsListener({ scrape: source.scrape });
			const port = await listen(server);
			try {
				const running = [];
				for (let i = 0; i < MAX_CONCURRENT_SCRAPES; i++) running.push(observed(send(port)));
				await waitFor(() => source.held.length === MAX_CONCURRENT_SCRAPES && source.held.every((s) => s.nextCalls > 1));
				const refused = await send(port);
				assert.strictEqual(refused.status, 503);
				assert.strictEqual(refused.headers['retry-after'], '1');
				assert.strictEqual(refused.body.length, 0);
				assert.strictEqual(source.held.length, MAX_CONCURRENT_SCRAPES);
				source.held[0].release();
				assert.strictEqual((await running[0]).status, 200);
				const recovered = observed(send(port));
				await waitFor(() => source.held.length === MAX_CONCURRENT_SCRAPES + 1);
				source.held[1].release();
				source.held[2].release();
				assert.strictEqual((await running[1]).status, 200);
				assert.strictEqual((await recovered).status, 200);
			} finally {
				for (const state of source.held) state.release();
				await close(server);
			}
		});

		it('releases the slot of a client that disconnects and stops its render', async () => {
			const endless = endlessScrape();
			const held = heldScrape();
			let calls = 0;
			const server = createMetricsListener({
				scrape: (format) => (calls++ < MAX_CONCURRENT_SCRAPES ? endless.scrape(format) : held.scrape(format)),
			});
			const port = await listen(server);
			try {
				for (let i = 0; i < MAX_CONCURRENT_SCRAPES; i++) {
					await new Promise((resolve, reject) => {
						const req = request({ host: '127.0.0.1', port, path: '/metrics', agent: false }, (res) => {
							res.once('data', () => {
								req.destroy();
								resolve();
							});
						});
						req.on('error', () => {});
						req.on('close', resolve);
						req.end();
						setTimeout(() => reject(new Error('no response')), 5000);
					});
				}
				await waitFor(() => endless.state.returned === MAX_CONCURRENT_SCRAPES);
				const nextCalls = endless.state.nextCalls;
				const after = observed(send(port));
				await waitFor(() => held.held.length === 1);
				held.held[0].release();
				assert.strictEqual((await after).status, 200);
				assert.strictEqual(endless.state.nextCalls, nextCalls, 'no render continued after its client left');
			} finally {
				for (const state of held.held) state.release();
				await close(server);
			}
		});

		it('lets a connection that pipelines scrapes and never reads hold only one slot', async () => {
			const endless = endlessScrape();
			const recording = recordingScrape();
			let stalling = true;
			const server = createMetricsListener({
				scrape: (format) => (stalling ? endless.scrape(format) : recording.scrape(format)),
			});
			let requests = 0;
			server.on('request', () => requests++);
			const port = await listen(server);
			const pipelined = connect(port, '127.0.0.1', () =>
				pipelined.write('GET /metrics HTTP/1.1\r\nHost: m\r\n\r\n'.repeat(MAX_CONCURRENT_SCRAPES))
			);
			pipelined.on('error', () => {});
			pipelined.pause();
			try {
				await waitFor(() => requests === MAX_CONCURRENT_SCRAPES);
				stalling = false;
				const other = await send(port);
				assert.strictEqual(other.status, 200);
				assert.strictEqual(recording.calls.length, 1);
			} finally {
				pipelined.destroy();
				await close(server);
			}
		});

		it('answers a GET pipelined behind a scrape with 503 after the scrape', async () => {
			const held = heldScrape();
			const server = createMetricsListener({ scrape: held.scrape });
			const port = await listen(server);
			try {
				const received = observed(
					exchange(
						port,
						'GET /metrics HTTP/1.1\r\nHost: m\r\n\r\nGET /metrics HTTP/1.1\r\nHost: m\r\nConnection: close\r\n\r\n'
					)
				);
				await waitFor(() => held.held.length === 1 && held.held[0].nextCalls > 1);
				held.held[0].release();
				const responses = (await received).split(/(?=HTTP\/1\.1 )/);
				assert.deepStrictEqual(
					responses.map((response) => response.slice(0, 12)),
					['HTTP/1.1 200', 'HTTP/1.1 503']
				);
				assert.match(responses[1], /\r\nRetry-After: 1\r\n/i);
				assert.strictEqual(held.held.length, 1);
			} finally {
				for (const state of held.held) state.release();
				await close(server);
			}
		});

		it('frees the slot of a pipelined scrape when its connection closes', async () => {
			const endless = endlessScrape();
			const held = heldScrape();
			let calls = 0;
			const server = createMetricsListener({
				scrape: (format) => (calls++ === 0 ? endless.scrape(format) : held.scrape(format)),
			});
			const port = await listen(server);
			const pipelined = connect(port, '127.0.0.1', () =>
				pipelined.write('GET /metrics HTTP/1.1\r\nHost: m\r\n\r\n'.repeat(MAX_CONCURRENT_SCRAPES))
			);
			pipelined.on('error', () => {});
			pipelined.pause();
			const requests = [];
			const tracked = (request) => {
				requests.push(request);
				return observed(request);
			};
			try {
				await waitFor(() => endless.state.nextCalls > 0);
				const holding = tracked(send(port));
				await waitFor(() => held.held.length === 1);
				pipelined.destroy();
				await waitFor(() => endless.state.returned === 1);
				const after = tracked(send(port));
				await waitFor(() => held.held.length === 2);
				held.held[1].release();
				assert.strictEqual((await after).status, 200);
				held.held[0].release();
				assert.strictEqual((await holding).status, 200);
			} finally {
				pipelined.destroy();
				for (const state of held.held) state.release();
				await close(server);
				await Promise.allSettled(requests);
			}
		});

		it('ends a scrape that outlives its deadline and frees its slot', async () => {
			const endless = endlessScrape();
			const server = createMetricsListener({ scrape: endless.scrape, responseTimeout: 300 });
			const port = await listen(server);
			try {
				const reading = connect(port, '127.0.0.1', () => reading.write('GET /metrics HTTP/1.1\r\nHost: m\r\n\r\n'));
				reading.resume();
				await new Promise((resolve) => reading.on('close', resolve));
				await waitFor(() => endless.state.returned === 1);
				const nextCalls = endless.state.nextCalls;
				await new Promise((resolve) => setTimeout(resolve, 50));
				assert.strictEqual(endless.state.nextCalls, nextCalls, 'the render stopped');
			} finally {
				await close(server);
			}
		});

		for (const [step, sabotage] of [
			[
				'before its headers are sent',
				(response) => {
					response.writeHead = (...args) => {
						delete response.writeHead;
						assert.strictEqual(args[0], 200);
						throw new Error('forced');
					};
				},
			],
			[
				'after its headers are sent',
				(response) => {
					response.writeHead = (...args) => {
						delete response.writeHead;
						response.writeHead(...args);
						response.on = () => {
							throw new Error('forced');
						};
					};
				},
			],
		]) {
			it(`frees the slot at once when a scrape's setup throws ${step}`, async () => {
				const recording = recordingScrape();
				let failing = true;
				const returned = [];
				const server = createMetricsListener({
					scrape(format) {
						if (!failing) return recording.scrape(format);
						const iterator = { next: async () => ({ done: false, value: 'a 1\n' }) };
						iterator.return = async () => {
							returned.push(true);
							throw new Error('forced on close');
						};
						return { [Symbol.asyncIterator]: () => iterator };
					},
				});
				const thrown = [];
				// an uncaught throw from the handler would end the process, so it is taken here
				const [handle] = server.listeners('request');
				server.off('request', handle);
				server.on('request', (request, response) => {
					if (failing) sabotage(response);
					try {
						handle(request, response);
					} catch (error) {
						thrown.push(error);
						request.socket.destroy();
					}
				});
				const port = await listen(server);
				try {
					for (let i = 0; i < MAX_CONCURRENT_SCRAPES + 1; i++) {
						const headers = i ? { 'Accept-Encoding': 'gzip' } : {};
						await assert.rejects(send(port, { headers }), { code: 'ECONNRESET' }, `scrape ${i}`);
					}
					assert.deepStrictEqual(thrown, []);
					await waitFor(() => returned.length === MAX_CONCURRENT_SCRAPES + 1);
					failing = false;
					assert.strictEqual((await send(port)).status, 200);
				} finally {
					await close(server);
				}
			});
		}

		it('closes silent, slow-header and stalled connections', async () => {
			const endless = endlessScrape();
			const server = createMetricsListener({
				scrape: endless.scrape,
				headersTimeout: 300,
				requestTimeout: 600,
				idleTimeout: 500,
				connectionsCheckingInterval: 50,
			});
			const port = await listen(server);
			const closed = (socket) => new Promise((resolve) => socket.on('close', resolve));
			try {
				const silent = connect(port, '127.0.0.1');
				silent.resume();
				const slow = connect(port, '127.0.0.1', () => slow.write('GET /metrics HTTP/1.1\r\nHost: metrics\r\n'));
				let slowResponse = '';
				slow.on('data', (chunk) => (slowResponse += chunk));
				const stalled = connect(port, '127.0.0.1', () =>
					stalled.write('GET /metrics HTTP/1.1\r\nHost: metrics\r\n\r\n')
				);
				await Promise.all([closed(silent), closed(slow)]);
				assert.match(slowResponse, /^HTTP\/1\.1 408/);
				await waitFor(() => endless.state.returned === 1, { timeout: 10000 });
				stalled.destroy();
			} finally {
				await close(server);
			}
		});
	});

	describe('startMetricsListener', () => {
		let previousPort;
		let previousHost;
		before(() => {
			previousPort = env.get(CONFIG_PARAMS.ANALYTICS_METRICSPORT);
			previousHost = env.get(CONFIG_PARAMS.ANALYTICS_METRICSHOST);
		});
		afterEach(() => {
			env.setProperty(CONFIG_PARAMS.ANALYTICS_METRICSPORT, previousPort);
			env.setProperty(CONFIG_PARAMS.ANALYTICS_METRICSHOST, previousHost);
		});

		const listeningServers = () => process.getActiveResourcesInfo().filter((type) => type === 'TCPServerWrap').length;

		it('opens no socket when analytics.metricsPort is unset', async () => {
			env.setProperty(CONFIG_PARAMS.ANALYTICS_METRICSPORT, undefined);
			const before = listeningServers();
			assert.strictEqual(await startMetricsListener(), undefined);
			assert.strictEqual(listeningServers(), before);
		});

		it('opens no socket for a blank or out-of-range port', async () => {
			const before = listeningServers();
			for (const port of [
				'',
				' ',
				0,
				-1,
				65536,
				9927.5,
				'9927.0',
				'1e3',
				'metrics',
				true,
				[9929],
				[],
				Object.create(null),
			]) {
				env.setProperty(CONFIG_PARAMS.ANALYTICS_METRICSPORT, port);
				assert.strictEqual(await startMetricsListener(), undefined, JSON.stringify(port));
			}
			assert.strictEqual(listeningServers(), before);
		});

		it('opens no socket for a host that is not a bare host name or address', async () => {
			env.setProperty(CONFIG_PARAMS.ANALYTICS_METRICSPORT, await freePort());
			const before = listeningServers();
			for (const host of ['http://user:secret@10.0.0.5', '10.0.0.5:9929', '[::1]', true, ['127.0.0.1']]) {
				env.setProperty(CONFIG_PARAMS.ANALYTICS_METRICSHOST, host);
				assert.strictEqual(await startMetricsListener(), undefined, host);
			}
			assert.strictEqual(listeningServers(), before);
		});

		it('binds loopback by default, for a blank host, and a configured host when given one', async () => {
			for (const host of [undefined, '', '  ']) {
				env.setProperty(CONFIG_PARAMS.ANALYTICS_METRICSPORT, await freePort());
				env.setProperty(CONFIG_PARAMS.ANALYTICS_METRICSHOST, host);
				const loopback = await startMetricsListener();
				try {
					assert.strictEqual(loopback.address().address, '127.0.0.1', JSON.stringify(host));
				} finally {
					await close(loopback);
				}
			}
			env.setProperty(CONFIG_PARAMS.ANALYTICS_METRICSPORT, String(await freePort()));
			env.setProperty(CONFIG_PARAMS.ANALYTICS_METRICSHOST, 'localhost');
			const named = await startMetricsListener();
			try {
				assert.ok(['127.0.0.1', '::1'].includes(named.address().address), named.address().address);
			} finally {
				await close(named);
			}
		});

		it('logs and resolves when the port is taken', async () => {
			const squatter = createMetricsListener({ scrape: recordingScrape().scrape });
			const port = await listen(squatter);
			try {
				env.setProperty(CONFIG_PARAMS.ANALYTICS_METRICSPORT, port);
				env.setProperty(CONFIG_PARAMS.ANALYTICS_METRICSHOST, '127.0.0.1');
				const before = listeningServers();
				assert.strictEqual(await startMetricsListener(), undefined);
				// the refused handle finishes closing on a later turn
				await waitFor(() => listeningServers() === before);
			} finally {
				await close(squatter);
			}
		});
	});
});
