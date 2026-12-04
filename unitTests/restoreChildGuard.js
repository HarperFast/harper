'use strict';

/**
 * A restore child that outlives its test keeps the instance slot (`.restore-child.lock`), and every
 * later restore or backup verification in the run is refused with 409: one stalled child once failed
 * 133 tests across four files. After each test, a child the runner still has live once the grace has
 * passed is killed. It reports rather than throws: a failing root `afterEach` makes Mocha skip every
 * later test.
 */
const RELEASE_GRACE_MS = 10_000;
const KILL_WAIT_MS = 10_000;
let runnerPaths;

// Reads only a runner a test already loaded: the source lane can hold both the TypeScript and the
// compiled copy, and this guard must load neither.
function liveChildren() {
	runnerPaths ??= [
		...new Set(
			['#src', '#js'].flatMap((prefix) => {
				try {
					return [require.resolve(`${prefix}/dataLayer/restoreChildRunner`)];
				} catch {
					return [];
				}
			})
		),
	];
	return runnerPaths.flatMap((path) => [...(require.cache[path]?.exports.liveRestoreChildren ?? [])]);
}

async function exitedWithin(ms) {
	const deadline = performance.now() + ms;
	while (liveChildren().length) {
		if (performance.now() >= deadline) return false;
		await new Promise((resolve) => setTimeout(resolve, 50));
	}
	return true;
}

/** Undefined when no restore child is left running; otherwise what was found and done. */
async function releaseRestoreChildSlot(graceMs = RELEASE_GRACE_MS) {
	if (await exitedWithin(graceMs)) return;
	const left = liveChildren();
	for (const child of left) {
		try {
			// the runner starts each child as its own process group, except on Windows
			process.kill(process.platform === 'win32' ? child.pid : -child.pid, 'SIGKILL');
		} catch {
			child.kill('SIGKILL');
		}
	}
	const ended = await exitedWithin(KILL_WAIT_MS);
	return (
		`restore child ${left.map((child) => child.pid).join(', ')} was still running ${graceMs}ms after the test; ` +
		(ended ? 'killed it' : 'killing it did not end it')
	);
}

module.exports = { releaseRestoreChildSlot };
