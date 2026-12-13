import { suite, test, before, after } from 'node:test';
import assert from 'node:assert';
import { resolve } from 'node:path';
import { setupHarperWithFixture, teardownHarper } from '@harperfast/integration-testing';
import { waitFor } from '../../unitTests/waitFor.js';

for (const nativeBun of process.env.HARPER_RUNTIME === 'bun' ? [false, true] : [false]) {
	suite(`HTTP read admission (#2755)${nativeBun ? ' (Bun.serve)' : ''}`, (ctx: any) => {
		before(async () => {
			await setupHarperWithFixture(ctx, resolve(import.meta.dirname, 'fixtures/request-queue'), {
				config: {
					http: {
						readRequestQueueLimit: 1,
						requestQueueLimit: 0,
						cors: true,
						corsAccessControlAllowHeaders: ['Accept', 'Content-Type', 'Authorization'],
						corsAccessList: ['https://queue.example'],
						securityHeaders: { 'X-Queue-Test': 'present' },
						...(nativeBun ? { webSocket: false } : {}),
					},
					...(nativeBun ? { mqtt: { webSocket: false } } : {}),
					threads: { count: 1 },
				},
			});
		});
		after(async () => {
			await teardownHarper(ctx);
		});

		test('sheds a GET burst with 503 and serves reads once the loop recovers', { timeout: 30_000 }, async () => {
			const url = ctx.harper.httpURL + '/QueueWork/1';
			const send = async () => {
				const response = await fetch(url, {
					headers: { Origin: 'https://queue.example' },
					signal: AbortSignal.timeout(15_000),
				});
				return {
					status: response.status,
					body: await response.text(),
					origin: response.headers.get('Access-Control-Allow-Origin'),
					configured: response.headers.get('X-Queue-Test'),
					vary: response.headers.get('Vary'),
				};
			};
			const firstWave = Array.from({ length: 64 }, send);
			await Promise.race(firstWave);
			const responses = await Promise.all([...firstWave, ...Array.from({ length: 64 }, send)]);
			assert(responses.some((response) => response.status === 200));
			const rejected = responses.filter((response) => response.status === 503);
			assert(rejected.length > 0, 'expected the configured read limit to shed GET requests');
			for (const response of rejected) {
				assert.equal(response.body, 'Service unavailable, exceeded request queue limit');
				assert.equal(response.origin, 'https://queue.example');
				assert.equal(response.configured, 'present');
				assert.match(response.vary ?? '', /origin/i);
			}
			for (const response of responses) assert([200, 503].includes(response.status));
			// The first read after the burst can still be measured against the probe stamp taken just after
			// the burst's last read, so a stall past the 1ms limit (preemption, GC) sheds it by design.
			const recoverBy = performance.now() + 5000;
			const stillShed = 'reads were still shed 5s after the burst ended';
			await waitFor(
				async () => {
					const remaining = recoverBy - performance.now();
					assert(remaining > 0, stillShed);
					const response = await fetch(url, { signal: AbortSignal.timeout(Math.ceil(remaining)) });
					if (response.status === 503) {
						assert.equal(await response.text(), 'Service unavailable, exceeded request queue limit');
						return false;
					}
					assert.equal(response.status, 200);
					assert.deepEqual(await response.json(), { ok: true });
					return true;
				},
				{ timeout: 5000, interval: 50, message: stillShed }
			);
		});

		test('preserves write admission on each runtime', { timeout: 30_000 }, async () => {
			const send = async () => {
				const response = await fetch(ctx.harper.httpURL + '/QueueWork/', {
					method: 'POST',
					body: '{}',
					headers: { 'Content-Type': 'application/json' },
					signal: AbortSignal.timeout(15_000),
				});
				await response.text();
				return response.status;
			};
			const firstWave = Array.from({ length: 64 }, send);
			await Promise.race(firstWave);
			const statuses = await Promise.all([...firstWave, ...Array.from({ length: 64 }, send)]);
			assert(statuses.some((status) => status >= 200 && status < 300));
			if (nativeBun) assert(statuses.every((status) => status >= 200 && status < 300));
			else assert(statuses.includes(503), 'expected the existing write queue to shed POST requests');
			for (const status of statuses) assert((status >= 200 && status < 300) || status === 503);
		});
	});
}
