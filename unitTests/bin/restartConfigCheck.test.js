'use strict';

const assert = require('node:assert');
const { readFileSync, writeFileSync } = require('node:fs');
const YAML = require('yaml');
const { supportedCompression } = require('../rocksdbBindings.mts').rocksdbBindings();
const { ROCKS_COMPRESSION_ALGORITHMS } = require('#src/utility/rocksCompressionConfig');
const { restart, assertRestartConfigLoads } = require('#src/bin/restart');
const { addJob } = require('#src/server/jobs/jobs');
const { assertBootConfigLoads, getConfigFilePath } = require('#src/config/configUtils');
const env = require('#src/utility/environment/environmentManager');
const { preserveRootConfig } = require('../rootConfigFixture.js');

function editRootConfig(path, value) {
	const doc = YAML.parseDocument(readFileSync(getConfigFilePath(), 'utf8'));
	doc.setIn(path, value);
	writeFileSync(getConfigFilePath(), String(doc));
	return readFileSync(getConfigFilePath(), 'utf8');
}

const refusal = (setting) => (error) =>
	error.statusCode === 400 &&
	error.message.includes('was not restarted because its configuration cannot be loaded') &&
	error.message.includes(setting);

describe('a restart checks the root config on disk before it stops anything', function () {
	this.timeout(20000);
	preserveRootConfig();

	it('accepts the config the run started with', async () => {
		const before = readFileSync(getConfigFilePath(), 'utf8');
		await assertRestartConfigLoads();
		assert.strictEqual(readFileSync(getConfigFilePath(), 'utf8'), before);
	});

	it('refuses the restart operation with a 400 naming the setting', async () => {
		const edited = editRootConfig(['storage', 'reclamation', 'interval'], '25d');
		const liveValue = env.get('storage_reclamation_interval');
		await assert.rejects(restart({ operation: 'restart' }), refusal('storage.reclamation.interval'));
		assert.strictEqual(readFileSync(getConfigFilePath(), 'utf8'), edited);
		assert.strictEqual(env.get('storage_reclamation_interval'), liveValue);
	});

	it('refuses restart_service before a job exists', async () => {
		editRootConfig(['http', 'keepAliveTimeout'], -1);
		await assert.rejects(
			addJob({ operation: 'restart_service', service: 'http_workers' }),
			refusal('http.keepAliveTimeout')
		);
	});

	it('refuses a codec this build cannot open', async function () {
		const missing = ROCKS_COMPRESSION_ALGORITHMS.find((codec) => !supportedCompression.includes(codec));
		if (!missing) this.skip();
		editRootConfig(['storage', 'rocks', 'compression'], missing);
		await assert.rejects(restart({ operation: 'restart' }), refusal('storage.rocks.compression'));
	});

	it('refuses a file that does not parse, without quoting it', async () => {
		writeFileSync(getConfigFilePath(), `${readFileSync(getConfigFilePath(), 'utf8')}\nsecret: [unclosed-value\n`);
		await assert.rejects(
			restart({ operation: 'restart' }),
			(error) =>
				error.statusCode === 500 && /was not restarted/.test(error.message) && !error.message.includes('unclosed-value')
		);
	});

	it('writes nothing while an env layer would change the file', () => {
		const previous = process.env.HARPER_SET_CONFIG;
		process.env.HARPER_SET_CONFIG = JSON.stringify({ logging: { level: 'trace' } });
		try {
			const valid = readFileSync(getConfigFilePath(), 'utf8');
			assertBootConfigLoads();
			assert.strictEqual(readFileSync(getConfigFilePath(), 'utf8'), valid);
			const edited = editRootConfig(['storage', 'reclamation', 'interval'], '25d');
			assert.throws(assertBootConfigLoads, (error) => error.statusCode === 400);
			assert.strictEqual(readFileSync(getConfigFilePath(), 'utf8'), edited);
		} finally {
			if (previous === undefined) delete process.env.HARPER_SET_CONFIG;
			else process.env.HARPER_SET_CONFIG = previous;
		}
	});

	it('checks what the env layers would make of the file', () => {
		const previous = process.env.HARPER_SET_CONFIG;
		process.env.HARPER_SET_CONFIG = JSON.stringify({ storage: { reclamation: { interval: '25d' } } });
		try {
			assert.throws(
				assertBootConfigLoads,
				(error) => error.statusCode === 400 && error.message.includes('storage.reclamation.interval')
			);
		} finally {
			if (previous === undefined) delete process.env.HARPER_SET_CONFIG;
			else process.env.HARPER_SET_CONFIG = previous;
		}
	});

	it('keeps the config in force when a restart message finds a bad file', () => {
		editRootConfig(['storage', 'reclamation', 'interval'], '25d');
		const liveValue = env.get('storage_reclamation_interval');
		env.reloadOrKeepSync();
		assert.strictEqual(env.get('storage_reclamation_interval'), liveValue);
	});
});
