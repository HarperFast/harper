'use strict';

const assert = require('node:assert');
const { readFileSync, rmSync } = require('node:fs');
const { join } = require('node:path');
const testUtils = require('../testUtils.js');
testUtils.preTestPrep();

const { CONFIG_PARAMS, CONFIG_PARAM_MAP, ROLLBACK_VERSION_CONFIG_KEY } = require('#src/utility/hdbTerms');
const {
	setConfiguration,
	getConfigFilePath,
	getComposedRollbackVersion,
	initConfig,
	flattenConfig,
} = require('#src/config/configUtils');
const { envLayerNaming } = require('#src/config/harperConfigEnvVars');
const assignCMDENVVariables = require('#src/utility/assignCmdEnvVariables');
const env = require('#src/utility/environment/environmentManager');
const { preserveRootConfig, readRootConfig, setRootConfigEntry } = require('../rootConfigFixture.js');

const ENV_LAYERS = ['HARPER_DEFAULT_CONFIG', 'HARPER_CONFIG', 'HARPER_SET_CONFIG'];
const set = (fields) => setConfiguration({ operation: 'set_configuration', ...fields });

describe('the rollbackVersion config key', () => {
	const savedLayers = {};
	before(() => {
		for (const layer of ENV_LAYERS) {
			savedLayers[layer] = process.env[layer];
			delete process.env[layer];
		}
	});
	preserveRootConfig();
	afterEach(() => {
		for (const layer of ENV_LAYERS) delete process.env[layer];
		delete process.env.ROLLBACKVERSION;
		initConfig(true);
	});
	after(() => {
		for (const layer of ENV_LAYERS) if (savedLayers[layer] !== undefined) process.env[layer] = savedLayers[layer];
	});

	describe('has one source of truth, the composed document', () => {
		it('is captured as the document holds it, where the flat config loses a map', () => {
			setRootConfigEntry(ROLLBACK_VERSION_CONFIG_KEY, { version: '5.4' });
			initConfig(true);
			assert.deepStrictEqual(getComposedRollbackVersion(), { value: { version: '5.4' } });
			assert.deepStrictEqual(flattenConfig({ rollbackVersion: { version: '5.4' } }), {
				rollbackversion_version: '5.4',
			});

			setRootConfigEntry(ROLLBACK_VERSION_CONFIG_KEY, '5.4');
			initConfig(true);
			assert.deepStrictEqual(getComposedRollbackVersion(), { value: '5.4' });
		});

		it('is not a bare environment variable or command-line argument, which a start applies after stores can open', () => {
			assert.strictEqual(CONFIG_PARAM_MAP[ROLLBACK_VERSION_CONFIG_KEY.toLowerCase()], undefined);
			assert.ok(!Object.values(CONFIG_PARAMS).includes(ROLLBACK_VERSION_CONFIG_KEY));
			process.env.ROLLBACKVERSION = '5.4';
			const assign = assignCMDENVVariables.default ?? assignCMDENVVariables;
			const assigned = Object.keys(assign(Object.keys(CONFIG_PARAM_MAP), true));
			assert.deepStrictEqual(
				assigned.filter((name) => name.toLowerCase() === 'rollbackversion'),
				[]
			);
			initConfig(true);
			assert.deepStrictEqual(getComposedRollbackVersion(), { value: undefined });
		});

		for (const layer of ENV_LAYERS) {
			it(`is read from ${layer}, and leaves with it`, () => {
				// HARPER_DEFAULT_CONFIG gives way to a key the file once held and lost, which earlier tests' edits read as.
				rmSync(join(env.get(CONFIG_PARAMS.ROOTPATH), 'backup', '.harper-config-state.json'), { force: true });
				process.env[layer] = JSON.stringify({ rollbackVersion: '5.4' });
				initConfig(true);
				assert.deepStrictEqual(getComposedRollbackVersion(), { value: '5.4' });
				assert.strictEqual(envLayerNaming(ROLLBACK_VERSION_CONFIG_KEY), layer);

				delete process.env[layer];
				initConfig(true);
				assert.deepStrictEqual(getComposedRollbackVersion(), { value: undefined });
				assert.strictEqual(envLayerNaming(ROLLBACK_VERSION_CONFIG_KEY), undefined);
			});
		}

		it('reaches the document as the number it is when a JSON layer leaves it unquoted', () => {
			process.env.HARPER_SET_CONFIG = '{"rollbackVersion":5.10}';
			initConfig(true);
			assert.deepStrictEqual(getComposedRollbackVersion(), { value: 5.1 });
		});
	});

	describe('set_configuration', () => {
		it("writes '5.10' as the string it is, for the next start to read", async () => {
			await set({ rollbackVersion: '5.10' });
			assert.strictEqual(readRootConfig().rollbackVersion, '5.10');
			assert.match(readFileSync(getConfigFilePath(), 'utf8'), /^rollbackVersion: "5\.10"$/m);
			assert.strictEqual(getComposedRollbackVersion().value, undefined, 'the running process composed without it');
			initConfig(true);
			assert.strictEqual(getComposedRollbackVersion().value, '5.10');
		});

		it('answers a repeat of the value it already wrote, leaving the file as it is', async () => {
			await set({ rollbackVersion: '5.4' });
			const written = readFileSync(getConfigFilePath(), 'utf8');
			await set({ rollbackVersion: '5.4' });
			assert.strictEqual(readFileSync(getConfigFilePath(), 'utf8'), written);
		});

		it('writes null, which is no setting', async () => {
			await set({ rollbackVersion: '5.4' });
			await set({ rollbackVersion: null });
			assert.strictEqual(readRootConfig().rollbackVersion, null);
		});

		for (const value of [5.1, 5, true, '5', 'v5.4', '', '5.x', {}, { version: '5.4' }, ['5.4']]) {
			it(`refuses ${JSON.stringify(value)} without writing any part of the request`, async () => {
				const before = readFileSync(getConfigFilePath(), 'utf8');
				await assert.rejects(
					set({ logging_level: 'fatal', rollbackVersion: value }),
					(error) =>
						error.statusCode === 400 && /rollbackVersion must be a string naming a major\.minor/.test(error.message)
				);
				assert.strictEqual(readFileSync(getConfigFilePath(), 'utf8'), before);
			});
		}

		for (const name of ['rollbackversion', 'ROLLBACKVERSION', 'rollback_version', 'RollbackVersion']) {
			it(`refuses ${name}, which is another key`, async () => {
				await assert.rejects(set({ [name]: '5.4' }), /unrecognized config parameter/);
				assert.strictEqual(readRootConfig()[name], undefined);
			});
		}
	});
});
