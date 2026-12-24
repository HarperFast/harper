'use strict';

const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const environment = require('#src/utility/environment/environmentManager');
const hdbTerms = require('#src/utility/hdbTerms');
const { getHdbPid, isProcessRunning } = require('#src/utility/processManagement/processManagement');
const { generateMainServerConfig } = require('#src/utility/processManagement/servicesConfig');

describe('process management PID file', () => {
	let originalHdbPath;
	let testHdbPath;

	before(() => {
		originalHdbPath = environment.getHdbBasePath();
		testHdbPath = fs.mkdtempSync(path.join(os.tmpdir(), 'harper-pid-test-'));
		environment.setHdbBasePath(testHdbPath);
	});

	after(() => {
		environment.setHdbBasePath(originalHdbPath);
		fs.rmSync(testHdbPath, { force: true, recursive: true });
	});

	it('treats PID 1 as stale when an init process owns it', function () {
		if (process.platform !== 'linux') this.skip();
		const pidOneName = fs.readFileSync('/proc/1/comm', 'utf8').trim();
		if (!['catatonit', 'docker-init', 'dumb-init', 'init', 's6-svscan', 'systemd', 'tini'].includes(pidOneName))
			this.skip();
		assert.equal(isProcessRunning(1), true);
		fs.writeFileSync(path.join(testHdbPath, hdbTerms.HDB_PID_FILE), '1\n');
		assert.equal(getHdbPid(), undefined);
	});
});

describe('main server config for a launched process', () => {
	let originalArgv;
	let originalReadOnlyEnv;

	beforeEach(() => {
		originalArgv = process.argv;
		originalReadOnlyEnv = process.env.HARPER_READONLY;
		delete process.env.HARPER_READONLY;
	});

	afterEach(() => {
		process.argv = originalArgv;
		if (originalReadOnlyEnv === undefined) delete process.env.HARPER_READONLY;
		else process.env.HARPER_READONLY = originalReadOnlyEnv;
	});

	for (const flag of ['--readonly', '--read-only']) {
		it(`carries ${flag} to the new process, which does not get this one's arguments`, () => {
			process.argv = [...originalArgv.slice(0, 2), 'start', flag];
			assert.strictEqual(generateMainServerConfig().env.HARPER_READONLY, 'true');
		});
	}

	it('drops an inherited STORAGE_READONLY that contradicts the argument, and keeps it otherwise', () => {
		const original = process.env.STORAGE_READONLY;
		process.env.STORAGE_READONLY = 'false';
		try {
			process.argv = [...originalArgv.slice(0, 2), 'start', '--storage_readOnly=true'];
			assert.strictEqual(generateMainServerConfig().env.STORAGE_READONLY, undefined);
			process.argv = [...originalArgv.slice(0, 2), 'start'];
			assert.strictEqual(generateMainServerConfig().env.STORAGE_READONLY, 'false');
		} finally {
			if (original === undefined) delete process.env.STORAGE_READONLY;
			else process.env.STORAGE_READONLY = original;
		}
	});

	it('leaves a launch without the flag writable', () => {
		process.argv = [...originalArgv.slice(0, 2), 'start'];
		assert.strictEqual(generateMainServerConfig().env.HARPER_READONLY, undefined);
	});
});
