'use strict';

const { execFile } = require('node:child_process');
const { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync } = require('node:fs');
const { join } = require('node:path');
const { promisify } = require('node:util');
const YAML = require('yaml');
const { setupTestDBPath } = require('../../testUtils');
const { getConfigFilePath } = require('#src/config/configUtils');

const FIXTURE = require.resolve('../fixtures/analyticsRestart.cjs');

describe('analytics in a new process', function () {
	this.timeout(90_000);

	// Runs the fixture once per mode, each a process of its own, on one root.
	async function runOnOneRoot(modes, variant, analyticsConfig) {
		const root = mkdtempSync(join(setupTestDBPath(), 'analytics-restart-'));
		for (const directory of ['database', 'log', 'components', 'keys']) mkdirSync(join(root, directory));
		const config = YAML.parse(readFileSync(getConfigFilePath(), 'utf8'));
		config.rootPath = root;
		config.storage.path = join(root, 'database');
		config.analytics = { ...config.analytics, ...analyticsConfig };
		writeFileSync(join(root, 'harper-config.yaml'), YAML.stringify(config));
		const childEnv = { ...process.env, ROOTPATH: root };
		for (const key of ['HARPER_CONFIG', 'HARPER_DEFAULT_CONFIG', 'HARPER_SET_CONFIG']) delete childEnv[key];
		try {
			for (const mode of modes)
				await promisify(execFile)(process.execPath, [FIXTURE, mode, variant], { env: childEnv, timeout: 40_000 });
		} finally {
			rmSync(root, { recursive: true, force: true, maxRetries: 5 });
		}
	}

	for (const variant of ['leftover', 'empty'])
		it(`aggregates in the next process what it received, and no stored report (${variant} hdb_raw_analytics)`, () =>
			runOnOneRoot(['seed', 'restart'], variant));

	it('reads both processes’ periods from the history store, and writes no hdb_analytics row, with analytics.history on', () =>
		runOnOneRoot(['seed', 'restart'], 'history', { history: true, replicate: false }));

	it('keeps no report while analytics.aggregatePeriod is 0', () => runOnOneRoot(['off'], '', { aggregatePeriod: 0 }));
});
