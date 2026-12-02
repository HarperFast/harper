/**
 * The replication send path reads this to decide whether it is mid-clone, and from which host
 * (harper-pro#737), so what these pin is that the answer comes off disk on every call — an env-var read
 * would stay latched in a worker thread after the main thread cleared it — and that a marker which
 * cannot name its source authorizes nothing.
 */

import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
	CLONE_ATTEMPT_FILE,
	CLONE_COMPLETION_GRACE_MS,
	CLONE_COMPLETED_AT_ENV,
	cloneAttemptPath,
	cloneAttemptSource,
	completeCloneAttempt,
	liveCloneAttempt,
	onCloneCopyFailure,
	reportCloneCopyFailure,
	reusableCloneAttemptId,
} from '#src/pro/cloneNode/cloneAttempt';

describe('clone-attempt marker (#737)', () => {
	let rootPath;
	let priorAttempt;
	let priorCompletedAt;
	const writeMarker = (contents) => writeFileSync(cloneAttemptPath(rootPath), contents);

	beforeEach(() => {
		rootPath = mkdtempSync(join(tmpdir(), 'harper-clone-attempt-'));
		priorAttempt = process.env.HARPER_CLONE_ATTEMPT;
		priorCompletedAt = process.env[CLONE_COMPLETED_AT_ENV];
		process.env.HARPER_CLONE_ATTEMPT = 'attempt-under-test';
		delete process.env[CLONE_COMPLETED_AT_ENV];
	});

	afterEach(() => {
		rmSync(rootPath, { recursive: true, force: true });
		if (priorAttempt === undefined) delete process.env.HARPER_CLONE_ATTEMPT;
		else process.env.HARPER_CLONE_ATTEMPT = priorAttempt;
		if (priorCompletedAt === undefined) delete process.env[CLONE_COMPLETED_AT_ENV];
		else process.env[CLONE_COMPLETED_AT_ENV] = priorCompletedAt;
	});

	it('has no source with no marker on disk', () => {
		assert.equal(cloneAttemptSource(rootPath), undefined);
	});

	it('reports the host being cloned from while the marker is on disk', () => {
		writeMarker(JSON.stringify({ attemptId: 'abc', leaderHost: 'leader.example' }));
		assert.equal(cloneAttemptSource(rootPath), 'leader.example');
	});

	it('reports the host during the completed-at grace', () => {
		writeMarker(JSON.stringify({ attemptId: 'abc', leaderHost: 'leader.example', completedAt: Date.now() }));
		assert.equal(cloneAttemptSource(rootPath), 'leader.example');
	});

	it('uses the inherited completion time when the disk stamp is absent', () => {
		writeMarker(JSON.stringify({ attemptId: 'abc', leaderHost: 'leader.example' }));
		process.env[CLONE_COMPLETED_AT_ENV] = String(Date.now());
		assert.equal(cloneAttemptSource(rootPath), 'leader.example');
	});

	it('expires an unstamped marker using the inherited completion time', () => {
		writeMarker(JSON.stringify({ attemptId: 'abc', leaderHost: 'leader.example' }));
		process.env[CLONE_COMPLETED_AT_ENV] = String(Date.now() - CLONE_COMPLETION_GRACE_MS);
		assert.equal(cloneAttemptSource(rootPath), undefined);
	});

	it('has no source after the completed-at grace', () => {
		writeMarker(
			JSON.stringify({
				attemptId: 'abc',
				leaderHost: 'leader.example',
				completedAt: Date.now() - CLONE_COMPLETION_GRACE_MS,
			})
		);
		assert.equal(cloneAttemptSource(rootPath), undefined);
	});

	it('has no source for a malformed completion time', () => {
		writeMarker(JSON.stringify({ attemptId: 'abc', leaderHost: 'leader.example', completedAt: 'recently' }));
		assert.equal(cloneAttemptSource(rootPath), undefined);
	});

	it('reports the source through a small backwards-clock correction', () => {
		writeMarker(
			JSON.stringify({
				attemptId: 'abc',
				leaderHost: 'leader.example',
				completedAt: Date.now() + CLONE_COMPLETION_GRACE_MS,
			})
		);
		assert.equal(cloneAttemptSource(rootPath), 'leader.example');
	});

	it('has no source for a completion time beyond the clock-skew bound', () => {
		writeMarker(
			JSON.stringify({ attemptId: 'abc', leaderHost: 'leader.example', completedAt: Date.now() + 10 * 60_000 })
		);
		assert.equal(cloneAttemptSource(rootPath), undefined);
	});

	it('marks an attempt complete without changing its identity', () => {
		writeMarker(JSON.stringify({ attemptId: 'abc', leaderHost: 'leader.example' }));
		assert.equal(completeCloneAttempt(rootPath, 1234), 'abc');
		assert.deepEqual(JSON.parse(readFileSync(cloneAttemptPath(rootPath), 'utf8')), {
			attemptId: 'abc',
			leaderHost: 'leader.example',
			completedAt: 1234,
		});
	});

	it('reports a completion-marker read failure so the caller can fail open', () => {
		assert.equal(completeCloneAttempt(rootPath, 1234), undefined);
	});

	it('fails open for a null marker during completion and source lookup', () => {
		writeMarker('null');
		assert.equal(completeCloneAttempt(rootPath, 1234), undefined);
		assert.equal(cloneAttemptSource(rootPath), undefined);
	});

	it('retains the attempt identity when only the completion stamp fails', () => {
		writeMarker(JSON.stringify({ attemptId: 'abc', leaderHost: 'leader.example' }));
		mkdirSync(`${cloneAttemptPath(rootPath)}.${process.pid}.tmp`);
		assert.equal(completeCloneAttempt(rootPath, 1234), 'abc');
		assert.deepEqual(JSON.parse(readFileSync(cloneAttemptPath(rootPath), 'utf8')), {
			attemptId: 'abc',
			leaderHost: 'leader.example',
		});
	});

	it('reuses only an unfinished attempt for the same leader', () => {
		assert.equal(reusableCloneAttemptId({ attemptId: 'abc', leaderHost: 'leader.example' }, 'leader.example'), 'abc');
		assert.equal(
			reusableCloneAttemptId(
				{ attemptId: 'abc', leaderHost: 'leader.example', completedAt: Date.now() },
				'leader.example'
			),
			undefined
		);
		assert.equal(
			reusableCloneAttemptId({ attemptId: 'abc', leaderHost: 'other.example' }, 'leader.example'),
			undefined
		);
	});

	it('stops reporting a source the moment the marker is removed', () => {
		writeMarker(JSON.stringify({ attemptId: 'abc', leaderHost: 'leader.example' }));
		rmSync(cloneAttemptPath(rootPath));
		assert.equal(cloneAttemptSource(rootPath), undefined);
	});

	it('has no source for a marker that does not name one', () => {
		writeMarker(JSON.stringify({ attemptId: 'abc' }));
		assert.equal(cloneAttemptSource(rootPath), undefined);
	});

	it('has no source for an unreadable marker', () => {
		writeMarker('{ not json');
		assert.equal(cloneAttemptSource(rootPath), undefined);
	});

	it('has no source when no root path is configured', () => {
		assert.equal(cloneAttemptSource(undefined), undefined);
	});

	it('has no source outside a clone run, however stale the marker on disk', () => {
		// A `harper run` restart never enters the clone path, so a marker left by a killed clone must not
		// authorize withholding for the life of the install.
		writeMarker(JSON.stringify({ attemptId: 'abc', leaderHost: 'leader.example' }));
		delete process.env.HARPER_CLONE_ATTEMPT;
		assert.equal(cloneAttemptSource(rootPath), undefined);
	});

	it('places the marker in the root path', () => {
		assert.equal(cloneAttemptPath(rootPath), join(rootPath, CLONE_ATTEMPT_FILE));
	});

	describe('liveCloneAttempt (#1236)', () => {
		it("names this process's attempt while its marker is in flight", () => {
			writeMarker(JSON.stringify({ attemptId: 'attempt-under-test', leaderHost: 'leader.example' }));
			assert.equal(liveCloneAttempt(rootPath), 'attempt-under-test');
		});

		it('still names it during the completed-at grace', () => {
			writeMarker(JSON.stringify({ attemptId: 'attempt-under-test', completedAt: Date.now() }));
			assert.equal(liveCloneAttempt(rootPath), 'attempt-under-test');
		});

		it('has none once the attempt is retired, though the variable lingers in this worker', () => {
			writeMarker(
				JSON.stringify({ attemptId: 'attempt-under-test', completedAt: Date.now() - CLONE_COMPLETION_GRACE_MS })
			);
			assert.equal(liveCloneAttempt(rootPath), undefined);
			rmSync(cloneAttemptPath(rootPath));
			assert.equal(liveCloneAttempt(rootPath), undefined);
		});

		it('has none when the marker names another attempt', () => {
			writeMarker(JSON.stringify({ attemptId: 'a-later-attempt' }));
			assert.equal(liveCloneAttempt(rootPath), undefined);
		});

		it('has none outside a clone run', () => {
			writeMarker(JSON.stringify({ attemptId: 'attempt-under-test' }));
			delete process.env.HARPER_CLONE_ATTEMPT;
			assert.equal(liveCloneAttempt(rootPath), undefined);
		});

		it('throws, rather than answering "no attempt", for a marker it cannot read', () => {
			writeMarker('{ not json');
			assert.throws(() => liveCloneAttempt(rootPath));
			for (const marker of [{ leaderHost: 'leader.example' }, { attemptId: '' }, { attemptId: ' ' }]) {
				writeMarker(JSON.stringify(marker));
				assert.throws(() => liveCloneAttempt(rootPath), /names no attempt/);
			}
			for (const completedAt of ['recently', '', ' ']) {
				writeMarker(JSON.stringify({ attemptId: 'attempt-under-test', completedAt }));
				assert.throws(() => liveCloneAttempt(rootPath), /unreadable completion time/);
			}
			rmSync(cloneAttemptPath(rootPath));
			mkdirSync(cloneAttemptPath(rootPath));
			assert.throws(() => liveCloneAttempt(rootPath));
		});
	});
});

describe('reportCloneCopyFailure', () => {
	it('reaches the listener directly on the main thread, where there is no port to post to', () => {
		const failures = [];
		onCloneCopyFailure((failure) => failures.push(failure));
		reportCloneCopyFailure({ database: 'data', message: 'boom' });
		assert.deepStrictEqual(failures, [{ database: 'data', message: 'boom' }]);
	});
});
