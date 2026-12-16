import { suite, test, before, after } from 'node:test';
import { equal } from 'node:assert';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { startHarper, teardownHarper } from '@harperfast/integration-testing';

process.env.HARPER_INTEGRATION_TEST_INSTALL_SCRIPT = join(
	import.meta.dirname ?? module.path,
	'..',
	'..',
	'..',
	'dist',
	'pro',
	'bin',
	'harper.js'
);

const AGGREGATE_PERIOD_SECONDS = 2;
const MAX_WAIT_RETRIES = 20;
const UNLICENSED_NOTICE = 'Unlicensed Harper Pro, this should only be used for educational and development purposes';

suite('Unlicensed notice', { timeout: 60000 }, (ctx) => {
	before(async () => {
		await startHarper(ctx, {
			config: {
				analytics: {
					aggregatePeriod: AGGREGATE_PERIOD_SECONDS,
				},
			},
		});
	});

	after(async () => {
		await teardownHarper(ctx);
	});

	function describeMetadata() {
		return fetch(ctx.harper.operationsAPIURL, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ operation: 'describe_all' }),
		});
	}

	test('a worker thread sends the notice on its first response', async () => {
		const response = await fetch(ctx.harper.httpURL);
		await response.arrayBuffer();
		equal(response.headers.get('x-license-info'), UNLICENSED_NOTICE);
	});

	// Only the usage listener sets the main thread's notice, so this fails when the listener is not registered there.
	test('the main thread sends the notice after analytics aggregation', async () => {
		let notice;
		for (let i = 0; i < MAX_WAIT_RETRIES && !notice; i++) {
			const response = await describeMetadata();
			await response.arrayBuffer();
			equal(response.status, 200);
			notice = response.headers.get('x-license-info');
			if (!notice) await delay(500);
		}
		equal(notice, UNLICENSED_NOTICE);
	});
});
