'use strict';

const assert = require('node:assert');
const { readFileSync, rmSync } = require('node:fs');
const { join } = require('node:path');
const YAML = require('yaml');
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
const { envLayerOwning, flattenObject } = require('#src/config/harperConfigEnvVars');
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

		it('reaches the document whole from a JSON layer, whatever the layer puts there', () => {
			for (const value of [{}, { version: '5.4' }, { $union: ['5.4'] }, { $union: 'not a list' }, '5.4', 5.1]) {
				assert.deepStrictEqual(flattenObject({ rollbackVersion: value, http: { port: 1 } }), {
					'rollbackVersion': value,
					'http.port': 1,
				});
				process.env.HARPER_SET_CONFIG = JSON.stringify({ rollbackVersion: value });
				initConfig(true);
				assert.deepStrictEqual(getComposedRollbackVersion(), { value }, JSON.stringify(value));
			}
		});

		it('carries a dotted key beneath it too, so a mistyped one holds instead of vanishing or stopping the start', () => {
			for (const value of [{}, { $union: 'not a list' }, '5.4']) {
				process.env.HARPER_SET_CONFIG = JSON.stringify({ 'rollbackVersion.typo': value });
				initConfig(true);
				assert.deepStrictEqual(getComposedRollbackVersion(), { value: { typo: value } }, JSON.stringify(value));
				assert.strictEqual(
					envLayerOwning(ROLLBACK_VERSION_CONFIG_KEY, env.get(CONFIG_PARAMS.ROOTPATH)).envVar,
					'HARPER_SET_CONFIG'
				);
			}
		});

		for (const layer of ENV_LAYERS) {
			it(`keeps the hold the file had through a mistyped dotted key in ${layer}, and after the key is corrected`, () => {
				const root = env.get(CONFIG_PARAMS.ROOTPATH);
				rmSync(join(root, 'backup', '.harper-config-state.json'), { force: true });
				setRootConfigEntry(ROLLBACK_VERSION_CONFIG_KEY, '5.4');
				const unrelated = { http: { compressionThreshold: 1300 } };

				process.env[layer] = JSON.stringify({ 'rollbackVersion.typo': {}, ...unrelated });
				initConfig(true);
				const held = getComposedRollbackVersion().value;
				assert.ok(held === '5.4' || typeof held === 'object', 'the file value, or a map that holds everything');

				process.env[layer] = JSON.stringify(unrelated);
				initConfig(true);
				assert.deepStrictEqual(getComposedRollbackVersion(), { value: '5.4' });
				assert.strictEqual(readRootConfig().rollbackVersion, '5.4');
			});
		}

		it('lets go of a mistyped dotted key when its variable drops it, so a lower variable can set the key', () => {
			const root = env.get(CONFIG_PARAMS.ROOTPATH);
			rmSync(join(root, 'backup', '.harper-config-state.json'), { force: true });
			const unrelated = { http: { compressionThreshold: 1300 } };
			process.env.HARPER_SET_CONFIG = JSON.stringify({ 'rollbackVersion.typo': {}, ...unrelated });
			initConfig(true);
			assert.deepStrictEqual(getComposedRollbackVersion(), { value: { typo: {} } });

			process.env.HARPER_SET_CONFIG = JSON.stringify(unrelated);
			process.env.HARPER_CONFIG = JSON.stringify({ rollbackVersion: '5.4' });
			initConfig(true);
			assert.deepStrictEqual(getComposedRollbackVersion(), { value: '5.4' });
			assert.deepStrictEqual(envLayerOwning(ROLLBACK_VERSION_CONFIG_KEY, root), {
				envVar: 'HARPER_CONFIG',
				pending: false,
			});

			delete process.env.HARPER_CONFIG;
			initConfig(true);
			assert.deepStrictEqual(getComposedRollbackVersion(), { value: undefined });
			assert.strictEqual(envLayerOwning(ROLLBACK_VERSION_CONFIG_KEY, root), undefined);
		});

		for (const [from, to] of [
			['HARPER_SET_CONFIG', 'HARPER_CONFIG'],
			['HARPER_SET_CONFIG', 'HARPER_DEFAULT_CONFIG'],
			['HARPER_CONFIG', 'HARPER_DEFAULT_CONFIG'],
		]) {
			it(`is in force at the start that moves it from ${from} to ${to}, while ${from} stays set`, () => {
				// Other tests restore the file under a variable's value, which the state records as an operator's removal.
				rmSync(join(env.get(CONFIG_PARAMS.ROOTPATH), 'backup', '.harper-config-state.json'), { force: true });
				process.env[from] = JSON.stringify({ rollbackVersion: '5.4', http: { compressionThreshold: 1300 } });
				initConfig(true);
				assert.deepStrictEqual(getComposedRollbackVersion(), { value: '5.4' });

				process.env[from] = JSON.stringify({ http: { compressionThreshold: 1300 } });
				process.env[to] = JSON.stringify({ rollbackVersion: '5.4' });
				initConfig(true);

				assert.deepStrictEqual(getComposedRollbackVersion(), { value: '5.4' });
				assert.strictEqual(readRootConfig().rollbackVersion, '5.4');
				assert.deepStrictEqual(envLayerOwning(ROLLBACK_VERSION_CONFIG_KEY, env.get(CONFIG_PARAMS.ROOTPATH)), {
					envVar: to,
					pending: false,
				});
			});
		}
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

		for (const layer of ENV_LAYERS) {
			it(`refuses a write while ${layer} defines the key, which would outlast the write or take the key with it`, async () => {
				const before = readFileSync(getConfigFilePath(), 'utf8');
				process.env[layer] = JSON.stringify({ rollbackVersion: '5.4' });
				try {
					await assert.rejects(
						set({ rollbackVersion: null }),
						(error) => error.statusCode === 409 && error.message.includes(layer)
					);
					assert.strictEqual(readFileSync(getConfigFilePath(), 'utf8'), before);
				} finally {
					delete process.env[layer];
				}
			});
		}

		it('refuses a write over a value whose variable is gone but which no start has yet cleared', async () => {
			process.env.HARPER_CONFIG = JSON.stringify({ rollbackVersion: '5.4' });
			initConfig(true);
			delete process.env.HARPER_CONFIG;
			const before = readFileSync(getConfigFilePath(), 'utf8');

			await assert.rejects(
				set({ rollbackVersion: '5.4' }),
				(error) => error.statusCode === 409 && /HARPER_CONFIG set at an earlier start/.test(error.message)
			);
			assert.strictEqual(readFileSync(getConfigFilePath(), 'utf8'), before);
		});
	});

	describe('envLayerOwning', () => {
		const root = () => env.get(CONFIG_PARAMS.ROOTPATH);

		it('names the variable this process was started with, and one whose removal no start has yet applied', () => {
			assert.strictEqual(envLayerOwning(ROLLBACK_VERSION_CONFIG_KEY, root()), undefined);

			process.env.HARPER_CONFIG = JSON.stringify({ rollbackVersion: '5.4' });
			initConfig(true);
			assert.deepStrictEqual(envLayerOwning(ROLLBACK_VERSION_CONFIG_KEY, root()), {
				envVar: 'HARPER_CONFIG',
				pending: false,
			});

			delete process.env.HARPER_CONFIG;
			assert.deepStrictEqual(envLayerOwning(ROLLBACK_VERSION_CONFIG_KEY, root()), {
				envVar: 'HARPER_CONFIG',
				pending: true,
			});

			initConfig(true);
			assert.strictEqual(envLayerOwning(ROLLBACK_VERSION_CONFIG_KEY, root()), undefined);
			assert.strictEqual(YAML.parse(readFileSync(getConfigFilePath(), 'utf8')).rollbackVersion, undefined);
		});

		it('does not name a variable for a value the operator wrote', () => {
			setRootConfigEntry(ROLLBACK_VERSION_CONFIG_KEY, '5.4');
			initConfig(true);
			assert.strictEqual(envLayerOwning(ROLLBACK_VERSION_CONFIG_KEY, root()), undefined);
		});
	});
});
