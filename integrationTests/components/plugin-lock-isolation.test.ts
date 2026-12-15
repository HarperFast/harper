/**
 * #2798's reproduction: two applications share a plugin, one's handleApplication outlasts its timeout, and the other
 * must still load on every worker rather than fail with "Timeout waiting for lock on <plugin>".
 *
 * The timeouts (10 s and 2 s, under the 30 s default) keep the hog's two per-worker loads, which take turns on its
 * lock, inside the harness's 60 s startup watchdog. The shared plugin is a fixture rather than jsResource because a
 * resource module cannot use top-level await, so it could only hold its load by blocking the thread.
 */
import { suite, test, before, after } from 'node:test';
import { strictEqual, doesNotMatch } from 'node:assert';
import { resolve, join } from 'node:path';
import { cp, mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { startHarper, teardownHarper, sendOperation, type ContextWithHarper } from '@harperfast/integration-testing';
import { waitForLogMatches } from './waitForLog.ts';

const FIXTURES = resolve(import.meta.dirname, '../fixtures/plugin-lock-isolation');
const THREADS = 2;

suite('a hung application load does not hold up another application sharing its plugin', (ctx: ContextWithHarper) => {
	let logFile: string;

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
		logFile = join(ctx.harper.logDir ?? join(ctx.harper.dataRootDir, 'log'), 'hdb.log');
	});

	after(async () => {
		await teardownHarper(ctx);
	});

	// The status aggregate takes the worst level any thread reports.
	test('the other application loads on every worker, and only the hung one fails', async () => {
		const { componentStatus } = await sendOperation(ctx.harper, { operation: 'get_status' });
		const entry = (name: string) => componentStatus.find((status: { name: string }) => status.name === name);
		const waiter = entry('lock-waiter.sharedLoadProbe');
		strictEqual(waiter?.status, 'healthy', JSON.stringify(waiter));
		strictEqual(Object.keys(waiter.lastChecked.workers).length, THREADS, JSON.stringify(waiter.lastChecked));
		strictEqual(entry('lock-hog.sharedLoadProbe')?.status, 'error', JSON.stringify(entry('lock-hog.sharedLoadProbe')));

		const response = await fetch(new URL('/lock-waiter', ctx.harper.httpURL));
		const body = await response.text();
		strictEqual(response.status, 200, `lock-waiter answered ${response.status}: ${body}`);
		strictEqual(JSON.parse(body).app, 'lock-waiter');
	});

	test('nothing waits out a lock', async () => {
		const log = await waitForLogMatches(
			logFile,
			[/handleApplication timed out after \d+ms for sharedLoadProbe on behalf of lock-hog/],
			60_000
		);
		doesNotMatch(log, /Timeout waiting for lock on sharedLoadProbe on behalf of lock-waiter/);
	});
});
