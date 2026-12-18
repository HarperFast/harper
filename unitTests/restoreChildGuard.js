'use strict';

/**
 * A restore child that outlives its test keeps the instance slot (`.restore-child.lock`), and every
 * later restore or backup verification in the run is refused with 409. After each test, a child the
 * runner still has live once the grace has passed is killed. It reports rather than throws: a failing
 * root `afterEach` makes Mocha skip every later test. It sees only children this thread forked; a
 * worker thread's runner keeps its own registry.
 */
// a test of the guard itself shortens the grace through the environment of the mocha it spawns
const RELEASE_GRACE_MS = Number(process.env.HARPER_TEST_RESTORE_CHILD_GRACE_MS) || 10_000;
const KILL_WAIT_MS = 10_000;

function liveChildren() {
	return [...(globalThis[Symbol.for('harper.liveRestoreChildren')]?.keys() ?? [])];
}

async function exitedWithin(ms) {
	const deadline = performance.now() + ms;
	while (liveChildren().length) {
		if (performance.now() >= deadline) return false;
		await new Promise((resolve) => setTimeout(resolve, 50));
	}
	return true;
}

async function releaseRestoreChildSlot(graceMs = RELEASE_GRACE_MS) {
	if (await exitedWithin(graceMs)) return;
	const runs = globalThis[Symbol.for('harper.liveRestoreChildren')];
	const left = liveChildren();
	for (const child of left) {
		// the kill rejects the run, which a test that leaked it may never have handled
		runs.get(child)?.catch(() => {});
		try {
			if (process.platform !== 'win32' && child.pid) process.kill(-child.pid, 'SIGKILL');
			else child.kill('SIGKILL');
		} catch {
			try {
				child.kill('SIGKILL');
			} catch {}
		}
	}
	const ended = await exitedWithin(KILL_WAIT_MS);
	return (
		`restore child ${left.map((child) => child.pid).join(', ')} was still running ${graceMs}ms after the test; ` +
		(ended ? 'killed it' : 'killing it did not end it')
	);
}

module.exports = { releaseRestoreChildSlot };
