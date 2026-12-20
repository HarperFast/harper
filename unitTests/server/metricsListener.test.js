'use strict';

require('../testUtils.js').preTestPrep();
const assert = require('node:assert');
const { request } = require('node:http');
const { connect } = require('node:net');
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
	return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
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

/** A scrape whose every call is recorded, yielding the given lines for each format. */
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

/** A scrape that yields one line and then waits until released; records whether it was cancelled. */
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

/** A scrape that never ends on its own, yielding a large chunk every turn of the event loop. */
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
			const headers = { 'content-type': 'application/json', 'content-length': Buffer.byteLength(operation) };
			const post = await send(port, { method: 'POST', path: '/', headers, body: operation });
			assert.strictEqual(post.status, 404);
			assert.strictEqual(post.headers['connection'], 'close');
			assert.strictEqual(post.body.length, 0);
			const get = await send(port, { headers: { 'content-length': 4 }, body: 'body' });
			assert.strictEqual(get.status, 413);
			assert.strictEqual(get.headers['connection'], 'close');
			const chunked = await send(port, { headers: { 'transfer-encoding': 'chunked' }, body: 'body' });
			assert.strictEqual(chunked.status, 413);
			assert.strictEqual(source.calls.length, 0);
		});
	});

	describe('accept-encoding', () => {
		it('takes gzip only when the client gives it a nonzero weight', () => {
			for (const header of ['gzip', 'GZIP', 'x-gzip', '*', 'deflate, gzip;q=0.5', 'gzip;q=0, gzip;q=1'])
				assert.strictEqual(acceptsGzip(header), true, header);
			for (const header of [undefined, '', 'br', 'identity', 'gzip;q=0', 'gzip;q=0, *', '*;q=0', 'gzip;q=bad'])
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
				for (let i = 0; i < MAX_CONCURRENT_SCRAPES; i++) running.push(send(port));
				await waitFor(() => source.held.length === MAX_CONCURRENT_SCRAPES && source.held.every((s) => s.nextCalls > 1));
				const refused = await send(port);
				assert.strictEqual(refused.status, 503);
				assert.strictEqual(refused.headers['retry-after'], '1');
				assert.strictEqual(refused.body.length, 0);
				assert.strictEqual(source.held.length, MAX_CONCURRENT_SCRAPES);
				source.held[0].release();
				assert.strictEqual((await running[0]).status, 200);
				const recovered = send(port);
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
				const after = send(port);
				await waitFor(() => held.held.length === 1);
				held.held[0].release();
				assert.strictEqual((await after).status, 200);
				assert.strictEqual(endless.state.nextCalls, nextCalls, 'no render continued after its client left');
			} finally {
				for (const state of held.held) state.release();
				await close(server);
			}
		});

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
				// writes the request and then never reads, so the response backs up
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

		it('binds loopback by default and a configured host when given one', async () => {
			env.setProperty(CONFIG_PARAMS.ANALYTICS_METRICSPORT, 0);
			env.setProperty(CONFIG_PARAMS.ANALYTICS_METRICSHOST, undefined);
			const loopback = await startMetricsListener();
			try {
				assert.strictEqual(loopback.address().address, '127.0.0.1');
			} finally {
				await close(loopback);
			}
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
