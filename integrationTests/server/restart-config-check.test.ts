/**
 * A restart boots its replacement from harper-config.yaml as it is on disk, so a hand-edited value boot validation
 * rejects would stop an instance nothing starts again.
 *
 * Reproduction:
 *   npm run test:integration -- "integrationTests/server/restart-config-check.test.ts"
 */
import { suite, test, before, after } from 'node:test';
import { deepStrictEqual, match, ok, strictEqual } from 'node:assert';
import { once } from 'node:events';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import type { ChildProcess } from 'node:child_process';
import YAML from 'yaml';

import { startHarper, teardownHarper, sendOperation, type ContextWithHarper } from '@harperfast/integration-testing';
import { waitFor } from '../../unitTests/waitFor.js';

async function operation(ctx: ContextWithHarper, body: object) {
	const response = await fetch(ctx.harper.operationsAPIURL, {
		method: 'POST',
		headers: { 'Content-Type': 'application/json' },
		body: JSON.stringify(body),
		signal: AbortSignal.timeout(30_000),
	});
	return { status: response.status, text: await response.text() };
}

async function exitOf(proc: ChildProcess, limitMs = 60_000) {
	if (proc.exitCode !== null || proc.signalCode !== null) return { code: proc.exitCode, signal: proc.signalCode };
	const killer = setTimeout(() => proc.kill('SIGKILL'), limitMs);
	try {
		const [code, signal] = await once(proc, 'exit');
		return { code, signal };
	} finally {
		clearTimeout(killer);
	}
}

suite('restart with a config file the next start would refuse', (ctx: ContextWithHarper) => {
	let configPath: string;
	let startedWith: string;

	async function writeSetting(path: string[], value: unknown) {
		const doc = YAML.parseDocument(startedWith);
		doc.setIn(path, value);
		await writeFile(configPath, String(doc));
		return String(doc);
	}

	// A teardown would begin 50 ms after the answer; this asserts the non-event, so it is a fixed wait.
	async function assertStillServing() {
		await sleep(2000);
		strictEqual(ctx.harper.process.exitCode, null, 'the process is still running');
		strictEqual(ctx.harper.process.signalCode, null);
		strictEqual((await operation(ctx, { operation: 'describe_all' })).status, 200);
		const response = await fetch(`${ctx.harper.httpURL}/`, { signal: AbortSignal.timeout(5000) });
		await response.arrayBuffer();
		ok(response.status < 500, `the HTTP workers still answer (${response.status})`);
	}

	before(async () => {
		// HARPER_EXIT_ON_RESTART makes an accepted restart observable as a clean exit, with no relaunched process
		// for the teardown to find.
		await startHarper(ctx, { config: { threads: { count: 2 } }, env: { HARPER_EXIT_ON_RESTART: 'true' } });
		configPath = join(ctx.harper.dataRootDir, 'harper-config.yaml');
		startedWith = await readFile(configPath, 'utf8');
	});

	after(async () => {
		await teardownHarper(ctx);
	});

	test('restart answers 400 naming the setting and the instance keeps serving', async () => {
		const edited = await writeSetting(['storage', 'reclamation', 'interval'], '25d');
		const refused = await operation(ctx, { operation: 'restart' });
		strictEqual(refused.status, 400, refused.text);
		match(refused.text, /was not restarted/);
		match(refused.text, /storage\.reclamation\.interval/);
		await assertStillServing();
		strictEqual(await readFile(configPath, 'utf8'), edited, 'the refusal did not rewrite the file');
	});

	test('restart_service answers 400 and starts no job', async () => {
		await writeSetting(['http', 'keepAliveTimeout'], -1);
		for (const service of ['http_workers', 'harperdb']) {
			const refused = await operation(ctx, { operation: 'restart_service', service });
			strictEqual(refused.status, 400, refused.text);
			match(refused.text, /http\.keepAliveTimeout/);
			ok(!/job_id/.test(refused.text), refused.text);
		}
		await assertStillServing();
	});

	test('a file that does not parse is refused too', async () => {
		await writeFile(configPath, `${startedWith}\nbroken: [unclosed-value\n`);
		const refused = await operation(ctx, { operation: 'restart' });
		strictEqual(refused.status, 500, refused.text);
		match(refused.text, /was not restarted/);
		ok(!refused.text.includes('unclosed-value'), refused.text);
		await assertStillServing();
	});

	test('once the file is fixed, restart_service and restart go ahead', async () => {
		await writeFile(configPath, startedWith);
		const job = await sendOperation(ctx.harper, { operation: 'restart_service', service: 'http_workers' });
		ok(job.job_id, JSON.stringify(job));
		await waitFor(async () => {
			const [record] = await sendOperation(ctx.harper, { operation: 'get_job', id: job.job_id });
			ok(record?.status !== 'ERROR', JSON.stringify(record));
			return record?.status === 'COMPLETE';
		}, 60_000);
		await assertStillServing();
		await sendOperation(ctx.harper, { operation: 'restart' });
		deepStrictEqual(await exitOf(ctx.harper.process), { code: 0, signal: null });
	});
});
