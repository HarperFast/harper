import assert from 'node:assert';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

describe('Concurrent sharded write owner preservation', function () {
	this.timeout(120_000);
	for (const patch of ['body', 'indexed'])
		it(`a committed PATCH from a stale base preserves the owner's complete row (${patch})`, () => {
			const root = mkdtempSync(join(tmpdir(), 'slot-concurrency-'));
			const fixture = join(import.meta.dirname, 'fixtures/concurrentMoves/round23-no-retry-replication.cjs');
			const env = { ...process.env, PROBE_PATCH: patch };
			function invoke(mode, store, output, source) {
				const child = spawnSync(process.execPath, [fixture, mode, store, output, ...(source ? [source] : [])], {
					env,
					timeout: 30_000,
					encoding: 'utf8',
				});
				assert.equal(child.status, 0, child.stderr);
				return JSON.parse(readFileSync(output, 'utf8'));
			}
			try {
				const sentPath = join(root, 'send.json');
				const sent = invoke('send', join(root, 'source'), sentPath);
				assert.equal(sent.error, undefined);
				assert.deepEqual(sent.aborts, []);
				assert.deepEqual(sent.attempts, [sent.originalId]);
				const received = invoke('receive', join(root, 'owner'), join(root, 'receive.json'), sentPath);
				const reopened = invoke('verify', join(root, 'owner'), join(root, 'reopen.json'));
				assert.deepEqual(reopened.primary, received.primary);
				assert.equal(received.primary.flags & 1, 0, 'the current owner must retain a complete body');
				assert.equal(received.primary.slot, undefined);
				assert.equal(received.primary.value.other, 'concurrent-other');
				assert.equal(received.primary.value.body, 'submitted');
				assert.equal(received.primary.value.score, patch === 'body' ? 2 : 3);
			} finally {
				rmSync(root, { recursive: true, force: true });
			}
		});
});
