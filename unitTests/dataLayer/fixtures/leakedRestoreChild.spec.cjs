'use strict';

const { join } = require('node:path');
const { runRestoreChild } = require('#src/dataLayer/restoreChildRunner');

// as testUtils.js does, so a rejection nothing handled fails whatever is running
process.on('unhandledRejection', (error) => {
	throw error;
});

describe('a test that leaks a restore child', function () {
	it('starts a restore child and returns without waiting for it', function () {
		process.execArgv.push('--require', join(__dirname, 'stalledExitRestoreChild.cjs'));
		process.env.HARPER_STALLED_CHILD_PID_FILE = join(process.env.LEAK_FIXTURE_DIR, 'leaked.pid');
		runRestoreChild('verify', { databaseName: 'absent', backupId: 1 }, { exitGraceMs: 600000 });
	});

	it('runs after it', function () {
		console.log('the next test ran');
	});
});
