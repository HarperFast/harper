const assert = require('node:assert');
const { mkdtempSync, rmSync, statSync, statfsSync, writeFileSync } = require('node:fs');
const { join } = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { stringify } = require('yaml');
const { RootConfigWatcher } = require('#src/config/RootConfigWatcher');
const { atomicWriteFile } = require('#src/config/configUtils');
const { _setRetryBudgetForTests } = require('#src/config/configReadRetry');
const { waitFor } = require('../waitFor');
const { PID_DIR_PATH } = require('../perPidRoot');

const EXT4_SUPER_MAGIC = 0xef53;

// On darwin chokidar watches the file through kqueue, whose registration lands only at the next event
// loop poll: a replace queued as a microtask from a `change` listener runs after chokidar re-watched the
// previous replacement and before that registration, so it reaches the window deterministically.
describe('RootConfigWatcher after the config file is replaced inside a re-watch', function () {
	this.timeout(30_000);
	let directory;
	let file;
	let watcher;
	let opensAtRace;
	let envPolling;

	// CHOKIDAR_USEPOLLING overrides the backend Harper asks for, and polling reports no native `rename`
	before(() => {
		envPolling = process.env.CHOKIDAR_USEPOLLING;
		delete process.env.CHOKIDAR_USEPOLLING;
	});

	after(() => {
		if (envPolling !== undefined) process.env.CHOKIDAR_USEPOLLING = envPolling;
	});

	beforeEach(async () => {
		// The checkout's filesystem rather than tmpdir(), which can be a tmpfs: ext4 (the CI checkout's) reuses a freed
		// inode number; btrfs, tmpfs and APFS do not.
		directory = mkdtempSync(join(PID_DIR_PATH, 'root-config-replaced-inode-'));
		file = join(directory, 'harper-config.yaml');
		atomicWriteFile(file, stringify({ value: 'initial' }));
		watcher = new RootConfigWatcher(file);
		await watcher.ready;
	});

	afterEach(() => {
		watcher?.close();
		rmSync(directory, { recursive: true, force: true });
	});

	function raceReplaceOnFirstChange(content) {
		const seen = [];
		let raced = false;
		watcher.on('change', (config) => {
			seen.push(config.value);
			if (raced) return;
			raced = true;
			queueMicrotask(() => {
				opensAtRace = watcher._openCountForTests;
				atomicWriteFile(file, stringify({ value: content }));
			});
		});
		return seen;
	}

	async function assertLaterWriteDelivered(seen) {
		// The raced replace re-opens a native watch (darwin: it strands; Linux: its native `rename`), so the write
		// must go to the re-opened, armed watch, after its pending verify-read, rather than reach the test through
		// either read.
		if (process.platform !== 'win32' && !watcher._usingPollingForTests)
			await waitFor(() => watcher._openCountForTests > opensAtRace && watcher._armedForTests, {
				timeout: 5000,
				message: 'the stranded watch was never re-opened and armed',
			});
		await delay(500);
		writeFileSync(file, stringify({ value: 'in-place' }));
		await waitFor(() => seen.at(-1) === 'in-place', {
			timeout: 5000,
			message: () => `a write after the raced replace was never delivered; saw ${JSON.stringify(seen)}`,
		});
	}

	it('keeps delivering writes after a replace lands inside the re-watch of the previous one', async () => {
		const seen = raceReplaceOnFirstChange('second');
		atomicWriteFile(file, stringify({ value: 'first' }));
		await waitFor(() => seen.includes('second'), 5000);
		await assertLaterWriteDelivered(seen);
	});

	it('re-opens the watch even when the raced replace carries identical content', async () => {
		const seen = raceReplaceOnFirstChange('first');
		atomicWriteFile(file, stringify({ value: 'first' }));
		await waitFor(() => seen.includes('first'), 5000);
		await assertLaterWriteDelivered(seen);
	});

	it('keeps delivering writes after back-to-back replaces reuse the watched inode number', async () => {
		const seen = [];
		watcher.on('change', (config) => seen.push(config.value));
		const native = process.platform === 'linux' && !watcher._usingPollingForTests;
		let reused = false;
		for (let attempt = 0; attempt < 3 && !reused; attempt++) {
			const watchedIno = statSync(file).ino;
			const opens = watcher._openCountForTests;
			atomicWriteFile(file, stringify({ value: `first-${attempt}` }));
			atomicWriteFile(file, stringify({ value: `second-${attempt}` }));
			reused = statSync(file).ino === watchedIno;
			await waitFor(() => seen.at(-1) === `second-${attempt}`, 5000);
			if (native)
				await waitFor(() => watcher._openCountForTests > opens && watcher._armedForTests, {
					timeout: 5000,
					message: `the watch was not re-opened and armed after the replaces (inode number reused: ${reused})`,
				});
		}
		if (process.platform === 'linux' && statfsSync(directory).type === EXT4_SUPER_MAGIC)
			assert.ok(reused, 'ext4 never gave the second replace the watched inode number');
		await delay(500);
		writeFileSync(file, stringify({ value: 'in-place' }));
		await waitFor(() => seen.at(-1) === 'in-place', {
			timeout: 5000,
			message: () =>
				`a write after two replaces was never delivered (inode number reused: ${reused}); saw ${JSON.stringify(seen)}`,
		});
	});

	it('re-opens a Linux native watch once for a single replace, and an in-place write not at all', async () => {
		const seen = [];
		watcher.on('change', (config) => seen.push(config.value));
		atomicWriteFile(file, stringify({ value: 'first' }));
		await waitFor(() => seen.includes('first'), 5000);
		await delay(300);
		const opens = process.platform === 'linux' && !watcher._usingPollingForTests ? 2 : 1;
		assert.strictEqual(watcher._openCountForTests, opens);
		writeFileSync(file, stringify({ value: 'in-place' }));
		await waitFor(() => seen.at(-1) === 'in-place', 5000);
		await delay(300);
		assert.strictEqual(watcher._openCountForTests, opens);
	});

	it('holds a pending ready for the replacement watch when a replace lands during a boot read retry', async () => {
		const bootFile = join(directory, 'boot.yaml');
		writeFileSync(bootFile, 'value: [unclosed');
		// the ladder must still be retrying when the repair lands, however slow the runner
		_setRetryBudgetForTests(30_000);
		const booting = new RootConfigWatcher(bootFile);
		try {
			let armedAtReady;
			booting.once('ready', () => (armedAtReady = booting._armedForTests));
			await waitFor(() => booting._armedForTests, 5000);
			// one retry rung after arming, so the next is a full backoff away when the replace lands
			const reads = booting._readCountForTests;
			await waitFor(() => booting._readCountForTests > reads, 5000);
			assert.strictEqual(armedAtReady, undefined);
			atomicWriteFile(bootFile, stringify({ value: 'repaired' }));
			const [config] = await booting.ready;
			assert.strictEqual(config.value, 'repaired');
			assert.strictEqual(armedAtReady, true);
		} finally {
			booting.close();
			_setRetryBudgetForTests();
		}
	});

	it('does not re-open for a sibling file while the config file is missing', async () => {
		const missing = new RootConfigWatcher(join(directory, 'absent.yaml'));
		try {
			await missing.ready;
			// chokidar arms its parent-directory watch for a missing file after `ready`
			await delay(300);
			atomicWriteFile(join(directory, 'sibling.yaml'), stringify({ value: 'sibling' }));
			writeFileSync(join(directory, 'scratch.tmp'), 'scratch');
			rmSync(join(directory, 'scratch.tmp'));
			await delay(300);
			assert.strictEqual(missing._openCountForTests, 1);
		} finally {
			missing.close();
		}
	});

	it('does not re-open a watch that was closed while its verify-read was pending', async () => {
		const seen = raceReplaceOnFirstChange('second');
		atomicWriteFile(file, stringify({ value: 'first' }));
		await waitFor(() => seen.includes('first'), 5000);
		const opens = watcher._openCountForTests;
		watcher.close();
		await delay(300);
		assert.strictEqual(watcher._openCountForTests, opens);
	});
});
