'use strict';

const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { spawnSync } = require('node:child_process');
const { Worker } = require('node:worker_threads');
const YAML = require('yaml');
const testUtils = require('../testUtils.js');
testUtils.preTestPrep();

const { OPERATIONS_ENUM, CONFIG_PARAMS } = require('#src/utility/hdbTerms');
const { packageJson } = require('#src/utility/packageUtils');
const harperLogger = require('#src/utility/logging/harper_logger');
const { getConfigPath, getRootConfigFilePath, initConfig } = require('#src/config/configUtils');
const { installApplications } = require('#src/components/Application');
const { componentPreparationLockPaths } = require('#src/components/componentPreparationLock');
const {
	registerGatedFeature,
	activateFeatures,
	getFeatureActivationStatus,
	featureActivationNeedsRestart,
	getFeatureActivationWorkerData,
	logRollbackHold,
	packRollbackVersion,
	resetFeatureActivationForTests,
} = require('#src/upgrade/featureActivation');

const CONFIG_FILE = getRootConfigFilePath();
const ROOT = path.dirname(CONFIG_FILE);
const SUPER_USER = { hdb_user: { username: 'admin', role: { permission: { super_user: true } } } };
const ENV_LAYERS = ['HARPER_DEFAULT_CONFIG', 'HARPER_CONFIG', 'HARPER_SET_CONFIG'];

describe('rollbackVersion and the features it holds', () => {
	let baseConfig;
	const savedLayers = {};
	const registered = [];
	const register = (definition) => {
		const feature = registerGatedFeature({ description: `test feature ${definition.name}`, ...definition });
		registered.push(feature);
		return feature;
	};
	const status = () => getFeatureActivationStatus();
	const statusOf = (name) => status().features.find((feature) => feature.name === name);
	const settingInFile = () => YAML.parse(fs.readFileSync(CONFIG_FILE, 'utf8')).rollbackVersion;

	/** The config file as an operator left it: `yamlText` is the text after `rollbackVersion:`, undefined for no key. */
	function writeConfigFile(yamlText) {
		fs.writeFileSync(
			CONFIG_FILE,
			yamlText === undefined ? baseConfig : `${baseConfig.trimEnd()}\nrollbackVersion: ${yamlText}\n`
		);
	}
	function restartProcess(runningVersion) {
		initConfig(true);
		resetFeatureActivationForTests(runningVersion);
	}
	function startProcess(runningVersion, yamlText) {
		writeConfigFile(yamlText);
		restartProcess(runningVersion);
	}

	before(() => {
		for (const layer of ENV_LAYERS) {
			savedLayers[layer] = process.env[layer];
			delete process.env[layer];
		}
		baseConfig = fs.readFileSync(CONFIG_FILE, 'utf8');
		assert.strictEqual(YAML.parse(baseConfig).rollbackVersion, undefined, 'the test root starts without the setting');
	});

	afterEach(() => {
		for (const feature of registered.splice(0)) feature.unregister();
		for (const layer of ENV_LAYERS) delete process.env[layer];
	});

	after(() => {
		for (const layer of ENV_LAYERS) if (savedLayers[layer] !== undefined) process.env[layer] = savedLayers[layer];
		startProcess(undefined, undefined);
	});

	describe('the default', () => {
		it('with no setting, every feature of the running version is on', () => {
			startProcess('5.5.2');
			const restartBound = register({ name: 'restartBound', version: '5.5', restartRequired: true });
			const live = register({ name: 'live', version: '5.5', restartRequired: false });

			assert.strictEqual(restartBound.enabled(), true);
			assert.strictEqual(live.enabled(), true);
			assert.deepStrictEqual(status(), {
				runningVersion: '5.5.2',
				rollbackVersion: null,
				features: [
					{
						name: 'restartBound',
						version: '5.5',
						description: 'test feature restartBound',
						restartRequired: true,
						enabled: true,
						state: 'active',
					},
					{
						name: 'live',
						version: '5.5',
						description: 'test feature live',
						restartRequired: false,
						enabled: true,
						state: 'active',
					},
				],
			});
			assert.strictEqual(featureActivationNeedsRestart(), false);
		});

		it('a null value is no setting', () => {
			startProcess('5.5.0', '~');
			assert.strictEqual(register({ name: 'from55', version: '5.5', restartRequired: false }).enabled(), true);
			assert.strictEqual(status().rollbackVersion, null);
		});

		it('holds every feature while no configuration has been composed, and decides nothing', () => {
			const fixture = path.join(__dirname, 'featureActivationUncomposed-fixture.cjs');
			const child = spawnSync(process.execPath, [...process.execArgv, fixture], { encoding: 'utf8' });
			assert.strictEqual(child.status, 0, child.stderr);
			assert.deepStrictEqual(JSON.parse(child.stdout), { composed: false, restartBound: false, live: false });
		});
	});

	describe('the setting', () => {
		it('holds the features that arrive after the version it names, and only those', () => {
			startProcess('5.5.0', "'5.4'");
			const from55 = register({ name: 'from55', version: '5.5', restartRequired: false });
			const from55Bound = register({ name: 'from55Bound', version: '5.5', restartRequired: true });
			const from54 = register({ name: 'from54', version: '5.4', restartRequired: false });

			assert.strictEqual(from55.enabled(), false);
			assert.strictEqual(from55Bound.enabled(), false);
			assert.strictEqual(from54.enabled(), true, 'the version it names can roll back from its own features');
			assert.strictEqual(status().rollbackVersion, '5.4');
			assert.deepStrictEqual(
				status().features.map(({ name, state, enabled }) => [name, state, enabled]),
				[
					['from55', 'held', false],
					['from55Bound', 'held', false],
					['from54', 'active', true],
				]
			);
			assert.strictEqual(featureActivationNeedsRestart(), false, 'a held feature is not waiting on a restart');
		});

		it('takes a full version as its major.minor', () => {
			startProcess('5.5.0', "'5.4.6'");
			assert.strictEqual(register({ name: 'from55', version: '5.5', restartRequired: false }).enabled(), false);
			assert.strictEqual(register({ name: 'from54', version: '5.4', restartRequired: false }).enabled(), true);
			assert.strictEqual(status().rollbackVersion, '5.4');
		});

		it('never reads an unquoted 5.10 as 5.1: it is not a version, so everything is held', () => {
			startProcess('5.11.0', '5.10');
			const features = ['5.11', '5.10', '5.2', '5.1'].map((version) =>
				register({ name: `from${version.replace('.', '')}`, version, restartRequired: false })
			);

			assert.strictEqual(typeof settingInFile(), 'number', 'control: YAML made a number of it');
			assert.deepStrictEqual(
				features.map((feature) => feature.enabled()),
				[false, false, false, false],
				'a number names no version; reading it as 5.1 would have turned 5.1 on and held 5.2'
			);
			assert.strictEqual(status().rollbackVersion, 'invalid');

			startProcess('5.11.0', "'5.10'");
			assert.deepStrictEqual(
				features.map((feature) => feature.enabled()),
				[false, true, true, true],
				'quoted, it holds what arrives after 5.10'
			);
			assert.strictEqual(status().rollbackVersion, '5.10');
		});

		for (const [title, yamlText] of [
			['a number', '5.4'],
			['a boolean', 'true'],
			['a v-prefixed version', 'v5.4'],
			['a major alone', "'5'"],
			['an empty string', "''"],
			['a range', "'5.x'"],
			['a major of 0', "'0.4'"],
			['a part of five digits', "'5.12345'"],
			['a list', "['5.4']"],
			['a map', "\n  version: '5.4'"],
			['an empty map', '{}'],
		]) {
			it(`holds every gated feature on a malformed value: ${title}`, () => {
				startProcess('5.5.0', yamlText);
				const from55 = register({ name: 'from55', version: '5.5', restartRequired: false });
				const from52 = register({ name: 'from52', version: '5.2', restartRequired: true });

				assert.strictEqual(from55.enabled(), false);
				assert.strictEqual(from52.enabled(), false, 'no version is known to be safe');
				assert.strictEqual(status().rollbackVersion, 'invalid');
				assert.deepStrictEqual(
					status().features.map(({ state }) => state),
					['held', 'held']
				);
			});
		}

		it('is never installed as an application, whatever a malformed value holds', async () => {
			const packageDir = fs.mkdtempSync(path.join(os.tmpdir(), 'harper-rollback-version-package-'));
			fs.writeFileSync(path.join(packageDir, 'package.json'), '{"name":"not-an-application","version":"1.0.0"}');
			try {
				startProcess('5.5.0', `\n  package: ${JSON.stringify(packageDir)}`);
				await installApplications();
				assert.strictEqual(
					fs.existsSync(path.join(getConfigPath(CONFIG_PARAMS.COMPONENTSROOT), 'rollbackVersion')),
					false
				);
				assert.strictEqual(status().rollbackVersion, 'invalid');
			} finally {
				fs.rmSync(packageDir, { recursive: true, force: true });
			}
		});

		for (const version of ['5.5', '5.5.3', '5.6', '6.0']) {
			it(`holds nothing when it names ${version}, which is not before the running 5.5`, () => {
				startProcess('5.5.0', `'${version}'`);
				assert.strictEqual(register({ name: 'from55', version: '5.5', restartRequired: true }).enabled(), true);
				assert.strictEqual(status().rollbackVersion, version.split('.').slice(0, 2).join('.'));
				assert.strictEqual(statusOf('from55').state, 'active');
			});
		}

		it('holds across more than one minor, and across a major', () => {
			startProcess('5.5.0', "'5.3'");
			const versions = ['5.5', '5.4', '5.3'];
			let features = versions.map((version) =>
				register({ name: `from${version.replace('.', '')}`, version, restartRequired: false })
			);
			assert.deepStrictEqual(
				features.map((feature) => feature.enabled()),
				[false, false, true]
			);

			startProcess('6.0.0', "'5.9'");
			features = [register({ name: 'from60', version: '6.0', restartRequired: false }), ...features];
			assert.deepStrictEqual(
				features.map((feature) => feature.enabled()),
				[false, true, true, true]
			);
		});

		it('is read when the process starts: an edit reaches a running process only through activate_features', () => {
			startProcess('5.5.0');
			const feature = register({ name: 'from55', version: '5.5', restartRequired: false });
			assert.strictEqual(feature.enabled(), true);

			writeConfigFile("'5.4'");
			initConfig(true);
			assert.strictEqual(feature.enabled(), true, 'a later composition does not turn a running feature off');
			assert.strictEqual(status().rollbackVersion, null);

			restartProcess('5.5.0');
			assert.strictEqual(feature.enabled(), false);
		});

		it('reads only a string as a version', () => {
			assert.strictEqual(packRollbackVersion('5.4'), 5 * 0x10000 + 4);
			assert.strictEqual(packRollbackVersion('5.10.2-beta.1'), 5 * 0x10000 + 10);
			for (const value of [5.4, 5, true, null, undefined, {}, ['5.4'], '5.4 ', ' 5.4', '5.4.x', '5..4', '-5.4']) {
				assert.strictEqual(packRollbackVersion(value), 0, JSON.stringify(value));
			}
		});
	});

	describe('through a JSON config layer', () => {
		const startWithLayer = (layer, config) => {
			writeConfigFile(undefined);
			process.env[layer] = JSON.stringify(config);
			restartProcess('5.5.0');
		};
		// what a start does once the variable is gone: the layer's value is taken back out of the file
		const clearLayers = () => {
			for (const layer of ENV_LAYERS) delete process.env[layer];
			restartProcess('5.5.0');
		};
		afterEach(clearLayers);

		for (const layer of ENV_LAYERS) {
			it(`${layer} sets it, and holds`, () => {
				startWithLayer(layer, { rollbackVersion: '5.4' });
				assert.strictEqual(register({ name: 'from55', version: '5.5', restartRequired: false }).enabled(), false);
				assert.strictEqual(status().rollbackVersion, '5.4');
				assert.strictEqual(settingInFile(), '5.4', 'a layer value is written to the file, as every layer value is');
			});
		}

		for (const [title, config] of [
			['a JSON number, which has already lost 5.10', { rollbackVersion: 5.1 }],
			['a map', { rollbackVersion: { version: '5.4' } }],
			['an empty object', { rollbackVersion: {} }],
			['a $union directive', { rollbackVersion: { $union: ['5.4'] } }],
			['a malformed directive', { rollbackVersion: { $union: '5.4' } }],
		]) {
			it(`holds everything when a layer carries ${title}`, () => {
				startWithLayer('HARPER_SET_CONFIG', config);
				assert.strictEqual(register({ name: 'from52', version: '5.2', restartRequired: false }).enabled(), false);
				assert.strictEqual(status().rollbackVersion, 'invalid');
			});
		}

		it('does not set it from a key of another spelling', () => {
			startWithLayer('HARPER_SET_CONFIG', { rollbackversion: '5.4', ROLLBACKVERSION: '5.4' });
			assert.strictEqual(register({ name: 'from55', version: '5.5', restartRequired: false }).enabled(), true);
			assert.strictEqual(status().rollbackVersion, null);
		});
	});

	describe('explicit configuration', () => {
		for (const [title, yamlText, held] of [
			['without the setting', undefined, false],
			['with the setting', "'5.4'", true],
		]) {
			it(`wins in both directions ${title}`, () => {
				startProcess('5.5.0', yamlText);
				let setting;
				const feature = register({
					name: 'liveFeature',
					version: '5.5',
					restartRequired: false,
					configured: () => setting,
				});
				const boundOn = register({
					name: 'boundOn',
					version: '5.5',
					restartRequired: true,
					configured: () => true,
				});
				const boundOff = register({
					name: 'boundOff',
					version: '5.5',
					restartRequired: true,
					configured: () => false,
				});

				assert.strictEqual(feature.enabled(), !held, 'unset follows the setting');
				assert.strictEqual(statusOf('liveFeature').state, held ? 'held' : 'active');
				setting = true;
				assert.strictEqual(feature.enabled(), true);
				assert.deepStrictEqual(
					{ state: statusOf('liveFeature').state, enabled: statusOf('liveFeature').enabled },
					{ state: 'configured', enabled: true }
				);
				setting = false;
				assert.strictEqual(feature.enabled(), false);
				assert.deepStrictEqual(
					{ state: statusOf('liveFeature').state, enabled: statusOf('liveFeature').enabled },
					{ state: 'configured', enabled: false }
				);
				setting = null;
				assert.strictEqual(feature.enabled(), !held, 'null defers to the setting');
				assert.strictEqual(boundOn.enabled(), true);
				assert.strictEqual(boundOff.enabled(), false);
				assert.strictEqual(statusOf('boundOn').state, 'configured');
				assert.strictEqual(statusOf('boundOff').state, 'configured');
			});
		}

		it('survives activate_features, which neither lists nor changes a configured feature', async () => {
			startProcess('5.5.0', "'5.4'");
			const off = register({ name: 'configuredOff', version: '5.5', restartRequired: false, configured: () => false });
			register({ name: 'configuredOn', version: '5.5', restartRequired: false, configured: () => true });
			const follows = register({ name: 'follows', version: '5.5', restartRequired: false });

			const response = await activateFeatures(SUPER_USER);

			assert.deepStrictEqual(
				response.activated.map(({ name }) => name),
				['follows']
			);
			assert.strictEqual(off.enabled(), false);
			assert.strictEqual(follows.enabled(), true);
		});

		it('a restart-bound feature keeps the setting its process started with', () => {
			startProcess('5.5.0');
			let setting = false;
			const feature = register({
				name: 'restartFeature',
				version: '5.5',
				restartRequired: true,
				configured: () => setting,
			});
			assert.strictEqual(feature.enabled(), false);

			setting = undefined;
			assert.strictEqual(feature.enabled(), false, 'an edit does not reach a running process');
			assert.strictEqual(statusOf('restartFeature').state, 'restart-pending');
			assert.strictEqual(featureActivationNeedsRestart(), true);

			restartProcess('5.5.0');
			assert.strictEqual(feature.enabled(), true);
			assert.strictEqual(featureActivationNeedsRestart(), false);
		});

		it('ignores a setting that is not a boolean, or that throws, and the feature follows rollbackVersion', async () => {
			startProcess('5.5.0', "'5.4'");
			const mistyped = register({ name: 'mistyped', version: '5.5', restartRequired: false, configured: () => 'true' });
			const throwing = register({
				name: 'throwing',
				version: '5.5',
				restartRequired: true,
				configured: () => {
					throw true;
				},
			});
			const valid = register({ name: 'valid', version: '5.5', restartRequired: false, configured: () => true });

			assert.strictEqual(mistyped.enabled(), false, 'a mistyped "true" must not turn a held feature on');
			assert.strictEqual(throwing.enabled(), false);
			assert.strictEqual(valid.enabled(), true, 'control: a boolean setting is honored');
			assert.deepStrictEqual(
				status().features.map(({ name, state }) => [name, state]),
				[
					['mistyped', 'held'],
					['throwing', 'held'],
					['valid', 'configured'],
				],
				'status answers for every feature'
			);
			const response = await activateFeatures(SUPER_USER);
			assert.deepStrictEqual(
				response.activated.map(({ name }) => name),
				['mistyped', 'throwing']
			);
			assert.strictEqual(mistyped.enabled(), true);
		});
	});

	describe('activate_features', () => {
		it('removes the setting from the file and the process, lists what it activated, and a restart keeps it', async () => {
			writeConfigFile("'5.4' # set before the upgrade");
			restartProcess('5.5.0');
			const live = register({ name: 'liveFeature', version: '5.5', restartRequired: false });
			const restartBound = register({ name: 'restartFeature', version: '5.5', restartRequired: true });
			register({ name: 'olderFeature', version: '5.4', restartRequired: false });

			const response = await activateFeatures(SUPER_USER);

			assert.deepStrictEqual(response, {
				message: 'Removed rollbackVersion (5.4) and activated 2 feature(s)',
				runningVersion: '5.5.0',
				activated: [
					{
						name: 'liveFeature',
						version: '5.5',
						description: 'test feature liveFeature',
						restartRequired: false,
						enabled: true,
						state: 'active',
					},
					{
						name: 'restartFeature',
						version: '5.5',
						description: 'test feature restartFeature',
						restartRequired: true,
						enabled: false,
						state: 'restart-pending',
					},
				],
				restartRequired: ['restartFeature'],
			});
			assert.strictEqual(live.enabled(), true, 'a feature that needs no restart is on at once');
			assert.strictEqual(restartBound.enabled(), false, 'a restart-bound one waits for the restart');
			assert.strictEqual(status().rollbackVersion, null);
			assert.strictEqual(featureActivationNeedsRestart(), true);
			assert.strictEqual(fs.readFileSync(CONFIG_FILE, 'utf8').trimEnd(), baseConfig.trimEnd(), 'only the key is gone');

			restartProcess('5.5.0');
			assert.strictEqual(live.enabled(), true);
			assert.strictEqual(restartBound.enabled(), true);
			assert.strictEqual(featureActivationNeedsRestart(), false);
		});

		it('with no setting is a no-op that says so, and writes nothing', async () => {
			startProcess('5.5.0');
			register({ name: 'from55', version: '5.5', restartRequired: false });
			const written = fs.statSync(CONFIG_FILE).mtimeMs;

			assert.deepStrictEqual(await activateFeatures(SUPER_USER), {
				message: 'Nothing to activate: rollbackVersion is not set',
				runningVersion: '5.5.0',
				activated: [],
				restartRequired: [],
			});
			assert.strictEqual(fs.statSync(CONFIG_FILE).mtimeMs, written);

			writeConfigFile('~');
			assert.match((await activateFeatures(SUPER_USER)).message, /rollbackVersion is not set/, 'null is no setting');
			assert.strictEqual(settingInFile(), null, 'and is left as written');
		});

		it('is a no-op the second time', async () => {
			startProcess('5.5.0', "'5.4'");
			register({ name: 'from55', version: '5.5', restartRequired: false });
			assert.strictEqual((await activateFeatures(SUPER_USER)).activated.length, 1);
			const repeat = await activateFeatures(SUPER_USER);
			assert.match(repeat.message, /rollbackVersion is not set/);
			assert.deepStrictEqual(repeat.activated, []);
		});

		it('removes a malformed value, which is how a node held by one is released without a restart', async () => {
			startProcess('5.5.0', '5.4');
			const feature = register({ name: 'from52', version: '5.2', restartRequired: false });
			assert.strictEqual(feature.enabled(), false);

			const response = await activateFeatures(SUPER_USER);

			assert.strictEqual(response.message, 'Removed rollbackVersion (an invalid value) and activated 1 feature(s)');
			assert.strictEqual(feature.enabled(), true);
			assert.strictEqual(settingInFile(), undefined);
		});

		it('removes a setting that held nothing, and lists nothing', async () => {
			startProcess('5.5.0', "'5.5'");
			register({ name: 'from55', version: '5.5', restartRequired: false });

			const response = await activateFeatures(SUPER_USER);

			assert.strictEqual(response.message, 'Removed rollbackVersion (5.5) and activated 0 feature(s)');
			assert.deepStrictEqual(response.activated, []);
			assert.strictEqual(settingInFile(), undefined);
			assert.strictEqual(status().rollbackVersion, null);
		});

		it('removes a setting written after the process started, which was never in force', async () => {
			startProcess('5.5.0');
			const feature = register({ name: 'from55', version: '5.5', restartRequired: false });
			writeConfigFile("'5.4'");

			const response = await activateFeatures(SUPER_USER);

			assert.match(response.message, /^Removed rollbackVersion from the configuration file\. It was not in force/);
			assert.deepStrictEqual(response.activated, []);
			assert.strictEqual(settingInFile(), undefined);
			restartProcess('5.5.0');
			assert.strictEqual(feature.enabled(), true, 'the next start does not find it');
		});

		it('releases a process still holding on a setting someone already deleted from the file', async () => {
			startProcess('5.5.0', "'5.4'");
			const feature = register({ name: 'from55', version: '5.5', restartRequired: false });
			writeConfigFile(undefined);
			assert.strictEqual(feature.enabled(), false);

			const response = await activateFeatures(SUPER_USER);

			assert.deepStrictEqual(
				response.activated.map(({ name }) => name),
				['from55']
			);
			assert.strictEqual(feature.enabled(), true);
		});

		it('changes nothing when the file does not parse, and a retry succeeds once it does', async () => {
			startProcess('5.5.0', "'5.4'");
			const feature = register({ name: 'from55', version: '5.5', restartRequired: false });
			const broken = `${fs.readFileSync(CONFIG_FILE, 'utf8')}\nhttp: [unclosed\n`;
			fs.writeFileSync(CONFIG_FILE, broken);

			await assert.rejects(activateFeatures(SUPER_USER), (error) => {
				assert.strictEqual(error.statusCode, 500);
				assert.match(error.message, /could not be read, so nothing was changed/);
				assert.ok(!error.message.includes(ROOT), 'the response must not carry the root path');
				return true;
			});
			assert.strictEqual(fs.readFileSync(CONFIG_FILE, 'utf8'), broken);
			assert.strictEqual(feature.enabled(), false);
			assert.strictEqual(status().rollbackVersion, '5.4');

			writeConfigFile("'5.4'");
			assert.strictEqual((await activateFeatures(SUPER_USER)).activated.length, 1);
			assert.strictEqual(feature.enabled(), true);
		});

		it('turns nothing on when the write fails, and a retry succeeds', async function () {
			// a directory the process cannot create a temporary file in
			if (process.platform === 'win32' || process.getuid?.() === 0) this.skip();
			startProcess('5.5.0', "'5.4'");
			const feature = register({ name: 'from55', version: '5.5', restartRequired: false });
			// the lock's own directory exists and stays writable, so the refusal is the config write's
			fs.mkdirSync(componentPreparationLockPaths(CONFIG_FILE).lockRoot, { recursive: true });
			fs.chmodSync(ROOT, 0o555);
			try {
				await assert.rejects(activateFeatures(SUPER_USER), (error) => {
					assert.strictEqual(error.statusCode, 500);
					assert.match(error.message, /could not be confirmed removed/);
					assert.ok(!error.message.includes(ROOT));
					return true;
				});
			} finally {
				fs.chmodSync(ROOT, 0o755);
			}
			assert.strictEqual(feature.enabled(), false, 'nothing is published before the file is durable');
			assert.strictEqual(status().rollbackVersion, '5.4');
			assert.strictEqual(settingInFile(), '5.4');

			assert.strictEqual((await activateFeatures(SUPER_USER)).activated.length, 1);
			assert.strictEqual(feature.enabled(), true);
			assert.strictEqual(settingInFile(), undefined);
		});

		it('confirms the file again after a failed removal, even when the key is by then gone and nothing is held', async function () {
			if (process.platform === 'win32' || process.getuid?.() === 0) this.skip();
			startProcess('5.5.0');
			writeConfigFile("'5.4'");
			fs.mkdirSync(componentPreparationLockPaths(CONFIG_FILE).lockRoot, { recursive: true });
			fs.chmodSync(ROOT, 0o555);
			try {
				await assert.rejects(activateFeatures(SUPER_USER), /could not be confirmed removed/);
			} finally {
				fs.chmodSync(ROOT, 0o755);
			}
			// what a rename that landed before its directory sync failed leaves behind
			writeConfigFile(undefined);

			assert.match(
				(await activateFeatures(SUPER_USER)).message,
				/^Removed rollbackVersion from the configuration file/
			);
			assert.strictEqual(
				(await activateFeatures(SUPER_USER)).message,
				'Nothing to activate: rollbackVersion is not set'
			);
		});

		it('turns nothing on when it cannot read which variable set the key', async () => {
			startProcess('5.5.0', "'5.4'");
			const feature = register({ name: 'from55', version: '5.5', restartRequired: false });
			const statePath = path.join(ROOT, 'backup', '.harper-config-state.json');
			const kept = fs.existsSync(statePath) ? fs.readFileSync(statePath) : undefined;
			fs.rmSync(statePath, { force: true });
			// a path that exists and cannot be read as a file, on every platform
			fs.mkdirSync(statePath, { recursive: true });
			try {
				await assert.rejects(activateFeatures(SUPER_USER), (error) => {
					assert.strictEqual(error.statusCode, 500);
					assert.ok(!error.message.includes(ROOT));
					return true;
				});
			} finally {
				fs.rmdirSync(statePath);
				if (kept) fs.writeFileSync(statePath, kept);
			}
			assert.strictEqual(feature.enabled(), false);
			assert.strictEqual(settingInFile(), '5.4');

			assert.strictEqual((await activateFeatures(SUPER_USER)).activated.length, 1);
		});

		for (const layer of ENV_LAYERS) {
			it(`refuses, naming ${layer}, while that variable sets it, and after the variable is gone until a restart clears it`, async () => {
				writeConfigFile(undefined);
				process.env[layer] = JSON.stringify({ rollbackVersion: '5.4' });
				restartProcess('5.5.0');
				const feature = register({ name: 'from55', version: '5.5', restartRequired: false });
				const refused = (expected) => (error) => {
					assert.strictEqual(error.statusCode, 409);
					assert.strictEqual(error.constructor.name, 'ClientError');
					assert.ok(error.message.includes(layer), error.message);
					assert.match(error.message, expected);
					return true;
				};

				await assert.rejects(activateFeatures(SUPER_USER), refused(/would put it back at the next start/));
				assert.strictEqual(feature.enabled(), false);
				assert.strictEqual(settingInFile(), '5.4', 'nothing was changed');
				assert.strictEqual(status().rollbackVersion, '5.4');

				// the variable was removed, but this process has not restarted: the file and its state still carry the value
				delete process.env[layer];
				await assert.rejects(activateFeatures(SUPER_USER), refused(/has not been cleared/));
				assert.strictEqual(feature.enabled(), false);
				assert.strictEqual(settingInFile(), '5.4');

				restartProcess('5.5.0');
				assert.strictEqual(settingInFile(), undefined, 'the restart took the value out with the variable');
				assert.strictEqual(feature.enabled(), true);
				assert.match((await activateFeatures(SUPER_USER)).message, /rollbackVersion is not set/);
			});
		}

		it('refuses when a layer names a key under it', async () => {
			writeConfigFile(undefined);
			process.env.HARPER_SET_CONFIG = JSON.stringify({ rollbackVersion: { version: '5.4' } });
			restartProcess('5.5.0');
			try {
				await assert.rejects(
					activateFeatures(SUPER_USER),
					(error) => error.statusCode === 409 && error.message.includes('HARPER_SET_CONFIG')
				);
			} finally {
				delete process.env.HARPER_SET_CONFIG;
				restartProcess('5.5.0');
			}
		});
	});

	describe('registry', () => {
		it('rejects a duplicate name, a version that is not a major.minor, one after the running version and an incomplete definition', () => {
			startProcess('5.5.0');
			const valid = { name: 'valid', version: '5.5', description: 'a feature', restartRequired: false };
			registered.push(registerGatedFeature(valid));
			assert.throws(() => registerGatedFeature(valid), /already registered/);
			const invalid = [
				{ ...valid, name: 'patch', version: '5.5.1' },
				{ ...valid, name: 'numeric', version: 5.5 },
				{ ...valid, name: 'majorZero', version: '0.5' },
				{ ...valid, name: 'afterRunning', version: '5.6' },
				{ ...valid, name: 'nextMajor', version: '6.0' },
				{ ...valid, name: 'noDescription', description: '' },
				{ ...valid, name: 'noRestartFlag', restartRequired: undefined },
				{ ...valid, name: 'configuredValue', configured: true },
				{ ...valid, name: '' },
				{ ...valid, name: '__proto__' },
				{ ...valid, name: 'two words' },
			];
			for (const definition of invalid) {
				assert.throws(() => registerGatedFeature(definition), /Gated feature|gated feature/, definition.name);
			}
			registered.push(registerGatedFeature({ ...valid, name: 'earlier', version: '5.2' }));
			assert.deepStrictEqual(
				status().features.map(({ name }) => name),
				['valid', 'earlier'],
				'a rejected definition is not registered'
			);
		});

		it('answers a feature named like an Object.prototype member from the setting', () => {
			startProcess('5.5.0', "'5.4'");
			const named = ['constructor', 'toString', 'hasOwnProperty'].map((name) =>
				register({ name, version: '5.5', restartRequired: true })
			);
			assert.deepStrictEqual(
				named.map((feature) => feature.enabled()),
				[false, false, false]
			);
			assert.deepStrictEqual(Object.keys(getFeatureActivationWorkerData().resolved).sort(), [
				'constructor',
				'hasOwnProperty',
				'toString',
			]);
		});

		it('reports the running version of the package', () => {
			startProcess(undefined);
			assert.strictEqual(status().runningVersion, packageJson.version);
		});
	});

	describe('the startup log line', () => {
		const logger = harperLogger.default ?? harperLogger;
		function linesLogged(run) {
			const lines = [];
			const saved = { notify: logger.notify, warn: logger.warn, error: logger.error };
			for (const level of Object.keys(saved)) logger[level] = (...args) => lines.push({ level, text: args.join(' ') });
			try {
				run();
			} finally {
				Object.assign(logger, saved);
			}
			return lines.filter(({ text }) => text.includes('rollbackVersion'));
		}

		it('is absent while the setting is', () => {
			startProcess('5.5.0');
			register({ name: 'from55', version: '5.5', restartRequired: true });
			assert.deepStrictEqual(linesLogged(logRollbackHold), []);
		});

		it('names the held features and the operation', () => {
			startProcess('5.5.0', "'5.4'");
			register({ name: 'heldFeature', version: '5.5', restartRequired: true });
			register({ name: 'configuredFeature', version: '5.5', restartRequired: false, configured: () => true });
			register({ name: 'olderFeature', version: '5.4', restartRequired: false });

			const lines = linesLogged(logRollbackHold);

			assert.strictEqual(lines.length, 1);
			assert.strictEqual(lines[0].level, 'notify');
			assert.match(lines[0].text, /^rollbackVersion 5\.4 is holding 1 feature\(s\) of 5\.5\.0 off: heldFeature\./);
			assert.ok(lines[0].text.includes(OPERATIONS_ENUM.ACTIVATE_FEATURES));
		});

		it('says so when the setting holds nothing', () => {
			startProcess('5.5.0', "'5.5'");
			register({ name: 'from55', version: '5.5', restartRequired: true });
			const lines = linesLogged(logRollbackHold);
			assert.strictEqual(lines.length, 1);
			assert.strictEqual(lines[0].level, 'notify');
			assert.match(lines[0].text, /is not before the running version 5\.5\.0, so it holds no feature off/);
		});

		it('says so when no registered feature arrives after the version it names', () => {
			startProcess('5.5.0', "'5.4'");
			register({ name: 'from54', version: '5.4', restartRequired: true });
			register({ name: 'configuredOn', version: '5.5', restartRequired: false, configured: () => true });
			assert.match(linesLogged(logRollbackHold)[0].text, /no feature of 5\.5\.0 is held off by it/);
		});

		it('warns that only the previous minor is tested when it names an earlier one', () => {
			startProcess('5.5.0', "'5.3'");
			register({ name: 'from55', version: '5.5', restartRequired: true });
			const lines = linesLogged(logRollbackHold);
			assert.deepStrictEqual(
				lines.map(({ level }) => level),
				['notify', 'warn']
			);
			assert.match(lines[1].text, /more than one minor version before 5\.5\.0/);

			startProcess('6.0.0', "'5.9'");
			assert.deepStrictEqual(
				linesLogged(logRollbackHold).map(({ level }) => level),
				['notify'],
				'the last minor of the major before is not known to be further back'
			);
			startProcess('6.1.0', "'5.9'");
			assert.strictEqual(linesLogged(logRollbackHold).at(-1).level, 'warn');
		});

		it('is an error for a malformed value, and never prints a map, a list or a string', () => {
			startProcess('5.5.0', '\n  password: sentinel-credential-9c1e');
			register({ name: 'from55', version: '5.5', restartRequired: false });
			let lines = linesLogged(logRollbackHold);
			assert.strictEqual(lines.length, 1);
			assert.strictEqual(lines[0].level, 'error');
			assert.match(lines[0].text, /^rollbackVersion is a map, not a quoted major\.minor version/);
			assert.match(lines[0].text, /every version-gated feature is held off: from55\./);
			assert.ok(!lines[0].text.includes('sentinel'));

			startProcess('5.11.0', '5.10');
			lines = linesLogged(logRollbackHold);
			assert.match(lines[0].text, /^rollbackVersion is the number 5\.1, not a quoted/, 'what YAML made of 5.10');

			startProcess('5.5.0', "'sentinel-credential-9c1e'");
			lines = linesLogged(logRollbackHold);
			assert.match(lines[0].text, /^rollbackVersion is a string that names no version, not a quoted/);
			assert.ok(!lines[0].text.includes('sentinel'), 'a string is never printed either');
		});
	});

	describe('worker threads', () => {
		const { startWorker } = require('#src/server/threads/manageThreads');
		const FIXTURE = path.join(__dirname, 'featureActivationWorker-fixture.cjs');
		const workers = [];

		function report(worker) {
			const nextReport = () =>
				new Promise((answer, reject) => {
					const onMessage = ({ type, ...answered }) => {
						if (type !== 'feature-activation-report') return;
						worker.off('message', onMessage);
						answer(answered);
					};
					worker.on('message', onMessage);
					worker.once('error', reject);
				});
			const ask = (type = 'feature-activation-ask') => {
				const answer = nextReport();
				worker.postMessage({ type });
				return answer;
			};
			return nextReport().then((first) => ({ report: first, ask }));
		}

		function spawn() {
			return new Promise((resolve, reject) => {
				const worker = startWorker(FIXTURE, {
					name: 'feature-activation-test',
					autoRestart: false,
					onStarted(spawned) {
						report(spawned).then(resolve, reject);
					},
				});
				workers.push(worker);
			});
		}

		afterEach(async () => {
			for (const worker of workers.splice(0)) {
				worker.wasShutdown = true;
				await worker.terminate();
			}
		});

		it('agree with the main thread at startup, see an activation live, and keep the startup answer when spawned after it', async function () {
			this.timeout(30000);
			startProcess('5.5.0', "'5.4'");
			const live = register({ name: 'workerLive', version: '5.5', restartRequired: false });
			const restartBound = register({ name: 'workerRestartBound', version: '5.5', restartRequired: true });
			let setting;
			const overridden = register({
				name: 'workerOverridden',
				version: '5.5',
				restartRequired: true,
				configured: () => setting,
			});
			const mainAnswers = () => ({
				rollbackVersion: status().rollbackVersion,
				workerLive: live.enabled(),
				workerRestartBound: restartBound.enabled(),
				workerOverridden: overridden.enabled(),
			});

			const first = await spawn();
			assert.deepStrictEqual(first.report, mainAnswers());
			assert.deepStrictEqual(first.report, {
				rollbackVersion: '5.4',
				workerLive: false,
				workerRestartBound: false,
				workerOverridden: false,
			});
			const refusal = await first.ask('feature-activation-activate');
			assert.match(refusal.activateError, /runs on the main thread/, 'a worker never activates by itself');
			assert.strictEqual(settingInFile(), '5.4');

			await activateFeatures(SUPER_USER);
			// what a worker reading its own configuration at spawn would now see
			setting = true;
			const afterActivation = {
				rollbackVersion: null,
				workerLive: true,
				workerRestartBound: false,
				workerOverridden: false,
			};
			assert.deepStrictEqual(mainAnswers(), afterActivation);
			assert.deepStrictEqual(await first.ask(), afterActivation, 'a running worker reads the shared value');

			const second = await spawn();
			assert.deepStrictEqual(
				second.report,
				afterActivation,
				'a worker spawned after the activation gets the answers the process started with'
			);
		});

		it('hand a worker the answers of the thread that spawns it', () => {
			startProcess('5.5.0', "'5.4'");
			register({ name: 'restartBound', version: '5.4', restartRequired: true });
			register({ name: 'heldBound', version: '5.5', restartRequired: true });
			register({ name: 'liveOnly', version: '5.5', restartRequired: false });
			register({ name: 'configuredOn', version: '5.5', restartRequired: true, configured: () => true });
			const data = getFeatureActivationWorkerData();
			assert.deepStrictEqual(
				data.resolved,
				{ restartBound: true, heldBound: false, configuredOn: true },
				'restart-bound answers only'
			);
			assert.ok(data.live instanceof SharedArrayBuffer);
			assert.strictEqual(data.startup, 5 * 0x10000 + 4);
			assert.strictEqual(new Int32Array(structuredClone(data).live)[0], 5 * 0x10000 + 4);
		});

		it('hold everything in a thread started without the state of its process', async function () {
			this.timeout(30000);
			startProcess('5.5.0');
			const worker = new Worker(FIXTURE, { workerData: {} });
			try {
				const { report: answered } = await report(worker);
				assert.deepStrictEqual(answered, {
					rollbackVersion: 'invalid',
					workerLive: false,
					workerRestartBound: false,
					workerOverridden: true,
				});
			} finally {
				await worker.terminate();
			}
		});
	});
});
