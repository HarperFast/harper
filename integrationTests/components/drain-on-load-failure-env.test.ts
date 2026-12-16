/**
 * Skipped on Windows: restart_service http_workers crashes Harper on Windows (HarperFast/harper#549).
 */
import { suite, test, before, after } from 'node:test';
import { ok, strictEqual } from 'node:assert';
import { resolve, join } from 'node:path';
import { cp, mkdtemp, writeFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { tmpdir } from 'node:os';
import { startHarper, teardownHarper, sendOperation, type ContextWithHarper } from '@harperfast/integration-testing';

const FIXTURES = resolve(import.meta.dirname, '../fixtures/drain-on-load-failure');
const GATED_APP = 'env-gated-app';

async function probe(ctx: ContextWithHarper) {
	const response = await fetch(new URL('/AvailabilityProbe', ctx.harper.httpURL));
	strictEqual(response.status, 200, await response.clone().text());
	return (await response.json()) as { status?: string; message?: string };
}

async function waitForProbe(ctx: ContextWithHarper, expected: string) {
	const deadline = Date.now() + 60_000;
	let last;
	do {
		last = await probe(ctx).catch((error) => ({ error: String(error) }));
		if ('status' in last && last.status === expected) return last;
		await delay(250);
	} while (Date.now() < deadline);
	ok(false, `expected availability ${expected} from a worker, last read ${JSON.stringify(last)}`);
}

suite(
	'drainOnLoadFailure, read from a worker as Fabric status-check reads it',
	{ skip: process.platform === 'win32' },
	(ctx: ContextWithHarper) => {
		let componentsDir: string;

		before(async () => {
			const dataRootDir = await mkdtemp(
				join(process.env.HARPER_INTEGRATION_TEST_INSTALL_PARENT_DIR || tmpdir(), 'harper-integration-test-')
			);
			ctx.harper = { dataRootDir };
			componentsDir = join(dataRootDir, 'components');
			for (const app of ['availability-probe', GATED_APP])
				await cp(join(FIXTURES, app), join(componentsDir, app), { recursive: true, dereference: true });
			await startHarper(ctx, { config: { threads: { count: 1 }, status: { drainOnLoadFailure: true } } });
		});

		after(async () => {
			await teardownHarper(ctx);
		});

		test('an application missing a required env value drains the node', async () => {
			await sendOperation(ctx.harper, { operation: 'set_status', id: 'availability', status: 'Available' });
			const availability = await waitForProbe(ctx, 'Unavailable');
			ok(availability.message?.includes(GATED_APP), availability.message);
		});

		// Main recorded the same failure and does not reload the application when the workers restart.
		test('fixing the application and restarting the workers puts the node back', async () => {
			await writeFile(join(componentsDir, GATED_APP, 'config.yaml'), 'rest: true\n');
			await sendOperation(ctx.harper, { operation: 'restart_service', service: 'http_workers' });
			await waitForProbe(ctx, 'Available');
		});
	}
);
