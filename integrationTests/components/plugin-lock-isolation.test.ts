/**
 * The v5 reproduction #2798 asked for: two applications share a plugin, one's handleApplication sleeps past its
 * timeout, and the other must still serve its routes on every worker. Before #2884 the load lock was keyed by plugin,
 * so the other application waited on it, failed with "Timeout waiting for lock on <plugin>" once the hold outlasted its
 * budget (its own timeout plus 5 s), and did not load on that thread: its routes stayed missing there until a restart.
 * The lock is now keyed by application and plugin. The timeouts are 10 s and 2 s rather than the 30 s default, which
 * keeps the same ordering inside the harness's startup watchdog.
 *
 * The shared plugin is a fixture rather than jsResource: a resource module has no top-level await, so jsResource's
 * load can only be held up by blocking its thread, which is not the asynchronous wait #2798 describes.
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
		// The hog loads first, so it takes the shared plugin's lock before the waiter asks for it.
		for (const app of ['lock-hog', 'lock-waiter'])
			await cp(join(FIXTURES, app), join(dataRootDir, 'components', app), { recursive: true, dereference: true });
		await startHarper(ctx, {
			config: { threads: { count: THREADS } },
			env: {
				HARPER_BUILTIN_COMPONENTS: `sharedLoadProbe=@/integrationTests/fixtures/plugin-lock-isolation/sharedLoadProbe.js`,
			},
		});
		logFile = join(ctx.harper.logDir ?? join(ctx.harper.dataRootDir, 'log'), 'hdb.log');
	});

	after(async () => {
		await teardownHarper(ctx);
	});

	// The status aggregate takes the worst level any thread reports, so one worker whose load failed shows here.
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
