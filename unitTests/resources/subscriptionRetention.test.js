const assert = require('node:assert');
const { fork } = require('node:child_process');
const { rmSync } = require('node:fs');
const path = require('node:path');
const { ENV_DIR_PATH } = require('../perPidRoot.js');

// A live subscription holds its listener's small state, not Table.subscribe()'s scope: a long-lived closure
// created inside subscribe() would retain that whole scope, the resource instance and every function declared
// there, about 700 bytes more per subscription. The ceiling sits between what a subscription retains and that,
// so a V8 or engine change does not trip it.
const CEILING_BYTES = 1000;
const CHILD_DEADLINE_MS = 60_000;
// the child reports a hang itself; this is for one whose event loop is blocked
const KILL_AFTER_MS = CHILD_DEADLINE_MS + 10_000;
const STDERR_TAIL = 64 * 1024;
// the storage and config overrides mocha.init.js deletes, which the child must not see before it runs that
const PARENT_OVERRIDES = new Set([
	'ROOTPATH',
	'STORAGE_PATH',
	'SCHEMAS_DATA_PATH',
	'HARPER_DEFAULT_CONFIG',
	'HARPER_CONFIG',
	'HARPER_SET_CONFIG',
]);

// A heap delta measured in the mocha process includes every other suite's work: unitTests/AGENTS.md, Remedy 3.
function measureInChildProcess() {
	const env = { ...process.env };
	for (const name of Object.keys(env)) if (PARENT_OVERRIDES.has(name.toUpperCase())) delete env[name];
	return new Promise((resolve, reject) => {
		const child = fork(path.join(__dirname, 'fixtures/subscriptionRetention.cjs'), [String(CHILD_DEADLINE_MS)], {
			env,
			stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
		});
		let stderr = '';
		let report;
		let deadlinePassed = false;
		let childError;
		let cleanupError;
		const timer = setTimeout(() => {
			// a descendant can hold stderr open after the child exits, and close waits for it
			child.stderr?.destroy();
			if (child.exitCode !== null || child.signalCode !== null) return;
			deadlinePassed = true;
			child.kill('SIGKILL');
		}, KILL_AFTER_MS);
		child.on('error', (error) => {
			childError ??= error;
			// a failed spawn, or a failed kill at the deadline: close may never come
			if (child.pid === undefined || deadlinePassed) {
				clearTimeout(timer);
				reject(error);
			}
		});
		child.stderr?.on('data', (chunk) => (stderr = (stderr + chunk).slice(-STDERR_TAIL)));
		child.on('message', (message) => (report = message));
		child.once('exit', () => {
			try {
				rmSync(path.join(ENV_DIR_PATH, String(child.pid)), { recursive: true, force: true, maxRetries: 5 });
			} catch (error) {
				cleanupError = error;
			}
		});
		// close, not exit: the report and stderr are complete only once the child's streams close
		child.once('close', (code, signal) => {
			clearTimeout(timer);
			if (child.pid === undefined) return;
			const measured = Number.isFinite(report?.collection) && Number.isFinite(report?.record);
			if (!deadlinePassed && code === 0 && measured && !cleanupError) return resolve(report);
			const ending = deadlinePassed ? `passed its ${KILL_AFTER_MS} ms deadline` : `exited with ${signal ?? code}`;
			const cause =
				report?.error ??
				childError?.message ??
				(cleanupError ? `its root could not be removed: ${cleanupError.message}` : 'no report');
			reject(new Error(`retention measurement ${ending}: ${cause}\n${stderr}`));
		});
	});
}

describe('Table.subscribe retention', function () {
	this.timeout(KILL_AFTER_MS + 10_000);
	let measured;
	before(async () => {
		measured = await measureInChildProcess();
	});

	it('keeps a live collection subscription under 1,000 bytes', () => {
		assert.ok(measured.collection < CEILING_BYTES, `${Math.round(measured.collection)} B retained per subscription`);
	});

	it('keeps a live record subscription under 1,000 bytes, once its current value is sent', () => {
		assert.ok(measured.record < CEILING_BYTES, `${Math.round(measured.record)} B retained per subscription`);
	});
});
