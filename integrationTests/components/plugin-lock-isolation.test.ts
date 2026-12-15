/**
 * #2798's reproduction: two applications share a plugin, one's handleApplication outlasts its timeout, and the other
 * must still load on every worker rather than fail with "Timeout waiting for lock on <plugin>".
 *
 * The timeouts (10 s and 2 s, under the 30 s default) keep the hog's per-worker loads (up to two), which take turns on its
 * lock, inside the harness's 60 s startup watchdog. The shared plugin is a fixture rather than jsResource because a
 * resource module cannot use top-level await, so it could only hold its load by blocking the thread.
 */
import { suite, test, before, after } from 'node:test';
import { strictEqual } from 'node:assert';
import { setTimeout as delay } from 'node:timers/promises';
import { resolve, join } from 'node:path';
import { cp, mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { startHarper, teardownHarper, sendOperation, type ContextWithHarper } from '@harperfast/integration-testing';

const FIXTURES = resolve(import.meta.dirname, '../fixtures/plugin-lock-isolation');
const THREADS = 2;
// Without SO_REUSEPORT, Windows runs a single HTTP worker whatever threads.count says (effectiveHttpThreadCount).
const WORKERS = process.platform === 'win32' ? 1 : THREADS;

suite('a hung application load does not hold up another application sharing its plugin', (ctx: ContextWithHarper) => {
	before(async () => {
		const dataRootDir = await mkdtemp(
			join(process.env.HARPER_INTEGRATION_TEST_INSTALL_PARENT_DIR || tmpdir(), 'harper-integration-test-')
		);
		ctx.harper = { dataRootDir };
		for (const app of ['lock-hog', 'lock-waiter'])
			await cp(join(FIXTURES, app), join(dataRootDir, 'components', app), { recursive: true, dereference: true });
		await startHarper(ctx, {
			config: { threads: { count: THREADS } },
			env: {
				HARPER_BUILTIN_COMPONENTS: `sharedLoadProbe=@/integrationTests/fixtures/plugin-lock-isolation/sharedLoadProbe.js`,
				LOCK_PROBE_HOG_STARTED: join(dataRootDir, 'hog-started'),
			},
		});
	});

	after(async () => {
		await teardownHarper(ctx);
	});

	// The status aggregate takes the worst level any thread reports, so a worker whose waiter timed out on the lock
	// shows as error. Startup can return before every worker has reported, or before the hog's loads time out.
	test('the other application loads on every worker, and only the hung one fails', async () => {
		const deadline = Date.now() + 45_000;
		const settled = (entry?: { status: string; lastChecked?: { workers?: object } }) =>
			Object.keys(entry?.lastChecked?.workers ?? {}).length >= WORKERS && entry.status !== 'loading';
		let componentStatus, waiter, hog;
		do {
			({ componentStatus } = await sendOperation(ctx.harper, { operation: 'get_status' }));
			waiter = componentStatus.find((status: { name: string }) => status.name === 'lock-waiter.sharedLoadProbe');
			hog = componentStatus.find((status: { name: string }) => status.name === 'lock-hog.sharedLoadProbe');
			if (settled(waiter) && settled(hog)) break;
			await delay(250);
		} while (Date.now() < deadline);
		strictEqual(Object.keys(waiter?.lastChecked?.workers ?? {}).length, WORKERS, JSON.stringify(waiter));
		strictEqual(waiter.status, 'healthy', JSON.stringify(waiter));
		strictEqual(hog?.status, 'error', JSON.stringify(hog));

		const response = await fetch(new URL('/lock-waiter', ctx.harper.httpURL));
		const body = await response.text();
		strictEqual(response.status, 200, `lock-waiter answered ${response.status}: ${body}`);
		strictEqual(JSON.parse(body).app, 'lock-waiter');
	});
});
