import assert from 'node:assert';
import { execFile } from 'node:child_process';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

const FIXTURE = fileURLToPath(new URL('fixtures/worker-teardown.mts', import.meta.url));

function run(mode: string): Promise<{ status: unknown[]; stdout: string; stderr: string }> {
	return new Promise((resolve) => {
		execFile(
			process.execPath,
			['--conditions=uws-checkout', FIXTURE, mode],
			{ timeout: 30_000 },
			(error, stdout, stderr) => resolve({ status: [error?.code ?? 0, error?.signal ?? null], stdout, stderr })
		);
	});
}

describe('worker teardown', () => {
	for (const [mode, how] of [
		['idle', 'is terminated while listening'],
		['terminate', 'is terminated with a request in flight and a WebSocket open'],
		['exit', 'exits itself with a request in flight and a WebSocket open'],
		['exit-in-message', 'exits in a message callback with a second message queued in the same write'],
		['exit-in-body', 'exits in an onData callback with a second chunk queued in the same write'],
		['terminate-after-early-response', 'is terminated after answering a request whose body is still arriving'],
	]) {
		it(`survives a worker that ${how}`, async () => {
			const { status, stdout, stderr } = await run(mode);
			assert.deepStrictEqual(status, [0, null], stderr.slice(-2000));
			assert.match(stdout, /survived/);
		});
	}
});
