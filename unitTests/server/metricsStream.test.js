'use strict';

require('../testUtils.js').preTestPrep();
const assert = require('node:assert');
const { PassThrough } = require('node:stream');
const Fastify = require('fastify');
const {
	bunDelegateToNodeServer,
	registerFallbackServer,
	registerFastifyInstance,
	httpServer,
	makeUwsHandler,
} = require('#src/server/http');
const { waitFor } = require('../waitFor.js');

describe('metrics through Fastify injection', function () {
	this.timeout(10000);
	for (const adapter of ['Bun', 'uWS']) {
		it('streams before completion and releases the producer on ' + adapter + ' cancellation', async () => {
			const port = adapter === 'Bun' ? 19466 : 19467;
			const app = Fastify();
			const source = new PassThrough();
			const controller = new AbortController();
			app.get('/metrics', (_request, reply) => {
				reply.type(adapter === 'Bun' ? 'application/openmetrics-text; version=1.0.0' : 'text/plain; version=0.0.4');
				source.write('# HELP');
				return reply.send(source);
			});
			registerFastifyInstance(port, app);
			try {
				if (adapter === 'Bun') {
					registerFallbackServer(port, app.server);
					const response = await bunDelegateToNodeServer(
						app.server,
						new Request('http://localhost/metrics', { signal: controller.signal })
					);
					const chunk = await response.body.getReader().read();
					assert.strictEqual(Buffer.from(chunk.value).toString(), '# HELP');
				} else {
					httpServer(() => ({ status: -1, headers: {} }), { port, name: 'metricsStream' });
					const response = await makeUwsHandler(
						port,
						false
					)({
						method: 'GET',
						url: '/metrics',
						pathname: '/metrics',
						headers: { asObject: {}, get: () => undefined },
						signal: controller.signal,
					});
					assert.strictEqual(typeof response.body.pipe, 'function');
				}
				controller.abort();
				await waitFor(() => source.destroyed, { timeout: 3000, interval: 10 });
			} finally {
				source.destroy();
				registerFastifyInstance(port, undefined);
				registerFallbackServer(port, undefined);
				await app.close();
			}
		});
	}
});
