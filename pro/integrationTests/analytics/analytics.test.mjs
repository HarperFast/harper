import { suite, test, before, after } from 'node:test';
import { ok } from 'node:assert';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { setupHarperWithFixture, teardownHarper } from '@harperfast/integration-testing';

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

const FIXTURE_PATH = join(import.meta.dirname ?? module.path, 'fixture');
const AGGREGATE_PERIOD_SECONDS = 2;
const MAX_WAIT_RETRIES = 10;

suite('Analytics profiling user code', { timeout: 60000 }, (ctx) => {
	let start;

	before(async () => {
		await setupHarperWithFixture(ctx, FIXTURE_PATH, {
			config: {
				analytics: {
					aggregatePeriod: AGGREGATE_PERIOD_SECONDS,
				},
				logging: {
					colors: false,
					stdStreams: false,
					console: true,
				},
			},
		});
		// The profiler captures one and two aggregate periods after a worker starts, and then not for a thousand
		// (pro/analytics/profile.ts), so all the work a test looks for runs now and not when that test starts.
		start = Date.now();
		await Promise.all([triggerCpuWork({ doExpensiveComputation: true }), triggerCpuWork({ spawnChildren: true })]);
	});

	after(async () => {
		await teardownHarper(ctx);
	});

	async function queryAnalytics() {
		const response = await fetch(ctx.harper.operationsAPIURL, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ operation: 'get_analytics', metric: 'cpu-usage', start_time: start }),
		});
		if (!response.ok) return [];
		const data = await response.json();
		return Array.isArray(data) ? data : [];
	}

	async function triggerCpuWork(body) {
		// Resources from a fixture component may be mounted at /CpuWork or /fixture/CpuWork
		// depending on the Harper version; try both.
		for (const path of ['/CpuWork', '/fixture/CpuWork']) {
			const response = await fetch(`${ctx.harper.httpURL}${path}`, {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify(body),
			});
			if (response.status < 400) return response;
		}
		throw new Error('CpuWork endpoint not reachable at /CpuWork or /fixture/CpuWork');
	}

	test('can sample user code and record it', async () => {
		let userUsageRecorded = false;
		let harperUsageRecorded = false;
		for (let i = 0; i < MAX_WAIT_RETRIES; i++) {
			await delay(1000);
			for (const { path, method } of await queryAnalytics()) {
				// child-process time is recorded under the same path
				if (path === 'user' && method !== 'child-processes') userUsageRecorded = true;
				if (path === 'harper') harperUsageRecorded = true;
			}
			if (userUsageRecorded && harperUsageRecorded) break;
		}

		ok(userUsageRecorded, 'user cpu-usage was recorded in analytics');
		ok(harperUsageRecorded, 'harper cpu-usage was recorded in analytics');
	});

	test('can track child process CPU time', async () => {
		let childProcessTime = 0;
		for (let i = 0; i < MAX_WAIT_RETRIES; i++) {
			await delay(1000);
			childProcessTime = 0;
			for (const { method, mean } of await queryAnalytics()) {
				if (method === 'child-processes') childProcessTime += mean;
			}
			if (childProcessTime > 0) break;
		}

		ok(childProcessTime > 0, 'child process CPU time should be greater than 0');
	});
});
