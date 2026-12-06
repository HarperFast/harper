const assert = require('node:assert');
const { mkdtempSync, rmSync, statSync, writeFileSync } = require('node:fs');
const { join } = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { stringify } = require('yaml');
const { RootConfigWatcher } = require('#src/config/RootConfigWatcher');
const { atomicWriteFile } = require('#src/config/configUtils');
const { waitFor } = require('../waitFor');
const { PID_DIR_PATH } = require('../perPidRoot');

// On darwin chokidar watches the file through kqueue, whose registration lands only at the next event
// loop poll: a replace queued as a microtask from a `change` listener runs after chokidar re-watched the
// previous replacement and before that registration, so it reaches the window deterministically.
describe('RootConfigWatcher after the config file is replaced inside a re-watch', function () {
	this.timeout(30_000);
	let directory;
	let file;
	let watcher;
	let opensAtRace;

	beforeEach(async () => {
		// The checkout's filesystem rather than tmpdir(), which can be a tmpfs: ext4 reuses a freed inode number, tmpfs does not.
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
		// On darwin the watch always strands, so the write must go to the re-opened, armed watch rather
		// than reach the test through that watch's arming re-read; elsewhere it need not strand.
		if (process.platform === 'darwin')
			await waitFor(() => watcher._openCountForTests > opensAtRace && watcher._armedForTests, {
				timeout: 5000,
				message: 'the stranded watch was never re-opened and armed',
			});
		else await delay(500);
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
		const watchedIno = statSync(file).ino;
		atomicWriteFile(file, stringify({ value: 'first' }));
		atomicWriteFile(file, stringify({ value: 'second' }));
		const reused = statSync(file).ino === watchedIno;
		await waitFor(() => seen.at(-1) === 'second', 5000);
		await delay(500);
		writeFileSync(file, stringify({ value: 'in-place' }));
		await waitFor(() => seen.at(-1) === 'in-place', {
			timeout: 5000,
			message: () =>
				`a write after two replaces was never delivered (inode number reused: ${reused}); saw ${JSON.stringify(seen)}`,
		});
	});

	it('re-opens a native watch once for a single replace, and an in-place write not at all', async () => {
		const seen = [];
		watcher.on('change', (config) => seen.push(config.value));
		atomicWriteFile(file, stringify({ value: 'first' }));
		await waitFor(() => seen.includes('first'), 5000);
		await delay(300);
		const opens = process.platform === 'win32' || watcher._usingPollingForTests ? 1 : 2;
		assert.strictEqual(watcher._openCountForTests, opens);
		writeFileSync(file, stringify({ value: 'in-place' }));
		await waitFor(() => seen.at(-1) === 'in-place', 5000);
		await delay(300);
		assert.strictEqual(watcher._openCountForTests, opens);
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
