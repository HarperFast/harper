'use strict';

const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const testUtils = require('../testUtils.js');
testUtils.preTestPrep();

const env = require('#src/utility/environment/environmentManager');
const { CONFIG_PARAMS, OPERATIONS_ENUM } = require('#src/utility/hdbTerms');
const { packageJson } = require('#src/utility/packageUtils');
const harperLogger = require('#src/utility/logging/harper_logger');
const featureActivation = require('#src/upgrade/featureActivation');
const {
	FEATURE_ACTIVATION_FILE,
	registerGatedFeature,
	seedNewInstall,
	confirmNewInstall,
	adoptExistingRoot,
	activateFeatures,
	getFeatureActivationStatus,
	featureActivationNeedsRestart,
	getFeatureActivationWorkerData,
	logWaitingFeatures,
	resetFeatureActivationForTests,
} = featureActivation;

const ROOT = env.get(CONFIG_PARAMS.ROOTPATH);
const STATE_FILE = path.join(ROOT, FEATURE_ACTIVATION_FILE);
const SUPER_USER = { hdb_user: { username: 'admin', role: { permission: { super_user: true } } } };

const readStateFile = () => JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));

/** A process of `runningVersion` starting on the root, with `fileContent` (or no file) as it finds it. */
function startProcess(runningVersion, fileContent) {
	if (fileContent === undefined) fs.rmSync(STATE_FILE, { force: true });
	else fs.writeFileSync(STATE_FILE, typeof fileContent === 'string' ? fileContent : JSON.stringify(fileContent));
	resetFeatureActivationForTests(runningVersion);
}

const restartProcess = (runningVersion) => resetFeatureActivationForTests(runningVersion);

describe('upgrade activation gate', () => {
	const registered = [];
	const register = (definition) => {
		const feature = registerGatedFeature({ description: `test feature ${definition.name}`, ...definition });
		registered.push(feature);
		return feature;
	};
	const statusOf = (name) => getFeatureActivationStatus().features.find((feature) => feature.name === name);

	before(() => {
		fs.mkdirSync(ROOT, { recursive: true });
	});

	afterEach(() => {
		for (const feature of registered.splice(0)) feature.unregister();
	});

	after(() => {
		fs.rmSync(STATE_FILE, { force: true });
		resetFeatureActivationForTests();
	});

	describe('where the activated version comes from', () => {
		it('a new install is activated at the installed version, in the installing process too', () => {
			startProcess('5.5.2');
			const atInstalled = register({ name: 'atInstalled', version: '5.5', restartRequired: true });
			const future = register({ name: 'future', version: '5.6', restartRequired: false });
			assert.strictEqual(atInstalled.enabled(), false, 'nothing is activated before the root is seeded');

			seedNewInstall(ROOT);

			assert.strictEqual(fs.existsSync(STATE_FILE), false, 'nothing is recorded while the install can still fail');
			assert.strictEqual(atInstalled.enabled(), true, 'a restart-bound feature asked before the seed takes it');
			confirmNewInstall(ROOT);
			assert.deepStrictEqual(readStateFile(), { activatedVersion: '5.5' });
			assert.strictEqual(future.enabled(), false);
			assert.strictEqual(getFeatureActivationStatus().activatedVersion, '5.5');
			assert.strictEqual(statusOf('atInstalled').state, 'active');
		});

		it('an install that stops before it is confirmed leaves no record for a later upgrade to trust', () => {
			startProcess('5.5.0');
			seedNewInstall(ROOT);
			// the install stops here; 5.4 installs on the root and is later upgraded
			restartProcess('5.5.0');
			const feature = register({ name: 'from55', version: '5.5', restartRequired: true });
			assert.strictEqual(feature.enabled(), false, 'off from the first read, before the history is readable');
			adoptExistingRoot(['5.4.6']);
			assert.deepStrictEqual(readStateFile(), { activatedVersion: '5.4' });
			assert.strictEqual(feature.enabled(), false);

			confirmNewInstall(ROOT);
			assert.deepStrictEqual(readStateFile(), { activatedVersion: '5.4' }, 'only the process that seeded confirms');
		});

		it('an in-place upgrade from a version without the value records the version it came from, and the new feature is off', () => {
			startProcess('5.5.0');
			const feature = register({ name: 'arrivesIn55', version: '5.5', restartRequired: false });
			const restartBound = register({ name: 'arrivesIn55AtStart', version: '5.5', restartRequired: true });

			adoptExistingRoot(['5.3.1', '5.4.6']);

			assert.deepStrictEqual(readStateFile(), { activatedVersion: '5.4' });
			assert.strictEqual(getFeatureActivationStatus().activatedVersion, '5.4');
			assert.strictEqual(feature.enabled(), false);
			assert.strictEqual(restartBound.enabled(), false);
			assert.strictEqual(statusOf('arrivesIn55').state, 'waiting');
			assert.strictEqual(featureActivationNeedsRestart(), false);
		});

		it('takes the latest record, not the highest: a node that went back before the gate adopts where it is', () => {
			startProcess('5.5.0');
			adoptExistingRoot(['5.4.6', '5.3.1']);
			assert.deepStrictEqual(readStateFile(), { activatedVersion: '5.3' });
		});

		it("keeps a record it finds while nothing has stamped the gate's first release", () => {
			startProcess('5.5.0', { activatedVersion: '5.3' });
			adoptExistingRoot(['5.3.1', '5.4.6']);
			assert.deepStrictEqual(readStateFile(), { activatedVersion: '5.3' }, 'the record is kept, not adopted over');
			assert.strictEqual(getFeatureActivationStatus().activatedVersion, '5.3');
		});

		it('refuses the start when a record it finds cannot be confirmed on disk', function () {
			if (process.platform === 'win32' || process.getuid?.() === 0) this.skip();
			startProcess('5.5.0', { activatedVersion: '5.3' });
			// readable, but its directory cannot be opened to sync the entry naming it
			fs.chmodSync(ROOT, 0o111);
			try {
				assert.throws(() => adoptExistingRoot(['5.3.1', '5.4.6']), /feature-activation\.json/);
			} finally {
				fs.chmodSync(ROOT, 0o755);
			}
			assert.deepStrictEqual(readStateFile(), { activatedVersion: '5.3' }, 'the record it found is left in place');
		});

		it('records an install whose confirmation failed when activate_features is run', () => {
			startProcess('5.5.0');
			seedNewInstall(ROOT);
			const feature = register({ name: 'from55', version: '5.5', restartRequired: false });
			assert.strictEqual(feature.enabled(), true, 'the installing process serves with the feature on');
			assert.strictEqual(fs.existsSync(STATE_FILE), false, 'the confirmation never wrote');

			const response = activateFeatures(SUPER_USER);

			assert.deepStrictEqual(readStateFile(), { activatedVersion: '5.5' });
			assert.deepStrictEqual(response.activated, [], 'nothing changed for the features already on');
			restartProcess('5.5.0');
			assert.strictEqual(feature.enabled(), true, 'the next process reads the record');
		});

		it('a second upgrade leaves the value unchanged, and so do a downgrade and a re-upgrade', () => {
			startProcess('5.5.0');
			adoptExistingRoot(['5.4.6']);
			const written = fs.statSync(STATE_FILE).mtimeMs;

			restartProcess('5.6.0');
			const from55 = register({ name: 'from55', version: '5.5', restartRequired: false });
			const from56 = register({ name: 'from56', version: '5.6', restartRequired: false });
			adoptExistingRoot(['5.4.6', '5.5.0']);
			assert.deepStrictEqual(readStateFile(), { activatedVersion: '5.4' });
			assert.strictEqual(from55.enabled(), false, 'the first upgrade\u2019s feature must not turn on at the second');
			assert.strictEqual(from56.enabled(), false);

			restartProcess('5.5.0');
			adoptExistingRoot(['5.4.6', '5.5.0', '5.6.0', '5.5.0']);
			restartProcess('5.6.0');
			adoptExistingRoot(['5.4.6', '5.5.0', '5.6.0', '5.5.0', '5.6.0']);
			assert.deepStrictEqual(readStateFile(), { activatedVersion: '5.4' });
			assert.strictEqual(fs.statSync(STATE_FILE).mtimeMs, written, 'the file was never rewritten');
			assert.strictEqual(getFeatureActivationStatus().activatedVersion, '5.4');
		});

		it('a value above the running version survives: an activated node that went back a minor keeps it', () => {
			startProcess('5.5.0', { activatedVersion: '5.6' });
			const from56 = register({ name: 'from56', version: '5.6', restartRequired: false });
			assert.strictEqual(from56.enabled(), true);
			const response = activateFeatures(SUPER_USER);
			assert.deepStrictEqual(readStateFile(), { activatedVersion: '5.6' }, 'activation never lowers the value');
			assert.strictEqual(response.activatedVersion, '5.6');
			assert.deepStrictEqual(response.activated, []);
		});
	});

	describe('missing or unreadable state never activates', () => {
		const HISTORIES_THAT_REACHED_THE_GATE = {
			'a lost file after an upgrade that was not activated, then a second upgrade': ['5.4.6', '5.5.0'],
			'a lost file on the running minor': ['5.4.6', '5.5.0', '5.6.0'],
			'a new install that lost its file': ['5.6.0'],
			'a root that ran a pre-release of the first gated minor': ['5.4.6', '5.5.0-alpha.1'],
		};
		for (const [title, history] of Object.entries(HISTORIES_THAT_REACHED_THE_GATE)) {
			it(`${title} stays unknown and off`, () => {
				startProcess('5.6.0');
				const from55 = register({ name: 'from55', version: '5.5', restartRequired: false });
				const from55AtStart = register({ name: 'from55AtStart', version: '5.5', restartRequired: true });

				adoptExistingRoot(history);

				assert.strictEqual(fs.existsSync(STATE_FILE), false, 'history must not be turned into a value');
				assert.strictEqual(from55.enabled(), false);
				assert.strictEqual(from55AtStart.enabled(), false);
				const status = getFeatureActivationStatus();
				assert.strictEqual(status.activatedVersion, null);
				assert.strictEqual(status.unknownReason, 'missing');
			});
		}

		it('writes nothing for an empty history or one it cannot parse', () => {
			startProcess('5.5.0');
			adoptExistingRoot([]);
			adoptExistingRoot(['5.4.6', undefined]);
			adoptExistingRoot(['not a version']);
			assert.strictEqual(fs.existsSync(STATE_FILE), false);
			assert.strictEqual(getFeatureActivationStatus().activatedVersion, null);
			adoptExistingRoot(['5.4.6']);
			assert.deepStrictEqual(readStateFile(), { activatedVersion: '5.4' }, 'control: a readable history adopts');
		});

		const UNREADABLE = {
			'truncated JSON': '{"activatedVersion": "5.',
			'a patch version': JSON.stringify({ activatedVersion: '5.5.0' }),
			'a number': JSON.stringify({ activatedVersion: 5.5 }),
			'no version': '{}',
			'an out-of-range version': JSON.stringify({ activatedVersion: '0.5' }),
			'an empty file': '',
		};
		for (const [title, content] of Object.entries(UNREADABLE)) {
			it(`${title} in the file is unreadable: off, and adoption leaves the file alone`, () => {
				startProcess('5.5.0', content);
				const feature = register({ name: 'from55', version: '5.5', restartRequired: false });

				adoptExistingRoot(['5.4.6']);

				assert.strictEqual(fs.readFileSync(STATE_FILE, 'utf8'), content);
				assert.strictEqual(feature.enabled(), false);
				const status = getFeatureActivationStatus();
				assert.strictEqual(status.activatedVersion, null);
				assert.strictEqual(status.unknownReason, 'unreadable');
			});
		}

		it('a file that cannot be read at all is inaccessible, not missing', () => {
			fs.rmSync(STATE_FILE, { force: true });
			fs.mkdirSync(STATE_FILE);
			try {
				resetFeatureActivationForTests('5.5.0');
				adoptExistingRoot(['5.4.6']);
				assert.strictEqual(getFeatureActivationStatus().unknownReason, 'inaccessible');
				assert.strictEqual(fs.statSync(STATE_FILE).isDirectory(), true);
			} finally {
				fs.rmdirSync(STATE_FILE);
			}
		});

		it('activate_features is the recovery from the unknown state', () => {
			startProcess('5.6.0', '{"activatedVersion": "5.');
			const feature = register({ name: 'from55', version: '5.5', restartRequired: false });
			const response = activateFeatures(SUPER_USER);
			assert.strictEqual(response.previousActivatedVersion, null);
			assert.deepStrictEqual(readStateFile(), { activatedVersion: '5.6' });
			assert.strictEqual(feature.enabled(), true);
			assert.strictEqual(getFeatureActivationStatus().unknownReason, undefined);
		});
	});

	describe('activate_features', () => {
		it('activates, lists what it activated and which of them need a restart, and is idempotent', () => {
			startProcess('5.5.3', { activatedVersion: '5.4' });
			const liveFeature = register({ name: 'liveFeature', version: '5.5', restartRequired: false });
			const restartFeature = register({ name: 'restartFeature', version: '5.5', restartRequired: true });
			const nextMinor = register({ name: 'nextMinor', version: '5.6', restartRequired: false });
			const configuredOff = register({
				name: 'configuredOff',
				version: '5.5',
				restartRequired: false,
				configured: () => false,
			});
			let editedSetting;
			const editedSinceStart = register({
				name: 'editedSinceStart',
				version: '5.5',
				restartRequired: true,
				configured: () => editedSetting,
			});
			assert.strictEqual(editedSinceStart.enabled(), false);
			editedSetting = true;
			assert.strictEqual(liveFeature.enabled(), false);
			assert.strictEqual(restartFeature.enabled(), false);

			const response = activateFeatures(SUPER_USER);

			assert.deepStrictEqual(readStateFile(), { activatedVersion: '5.5' });
			assert.strictEqual(response.runningVersion, '5.5.3');
			assert.strictEqual(response.activatedVersion, '5.5');
			assert.strictEqual(response.previousActivatedVersion, '5.4');
			assert.deepStrictEqual(
				response.activated.map(({ name, state, enabled }) => ({ name, state, enabled })),
				[
					{ name: 'liveFeature', state: 'active', enabled: true },
					{ name: 'restartFeature', state: 'restart-pending', enabled: false },
				]
			);
			assert.deepStrictEqual(response.restartRequired, ['restartFeature']);
			assert.strictEqual(liveFeature.enabled(), true, 'a live feature turns on with the activation');
			assert.strictEqual(restartFeature.enabled(), false, 'a restart-bound feature keeps its answer');
			assert.strictEqual(nextMinor.enabled(), false, 'activation stops at the running version');
			assert.strictEqual(configuredOff.enabled(), false, 'a feature with a setting is not in the activated list');
			assert.strictEqual(
				statusOf('editedSinceStart').state,
				'restart-pending',
				'pending on its setting, not on this call'
			);
			assert.strictEqual(featureActivationNeedsRestart(), true);

			const written = fs.statSync(STATE_FILE).mtimeMs;
			const again = activateFeatures(SUPER_USER);
			assert.deepStrictEqual(again.activated, []);
			assert.deepStrictEqual(again.restartRequired, []);
			assert.strictEqual(again.activatedVersion, '5.5');
			assert.strictEqual(again.previousActivatedVersion, '5.5');
			assert.strictEqual(fs.statSync(STATE_FILE).mtimeMs, written, 'a repeat call writes nothing');
			assert.strictEqual(featureActivationNeedsRestart(), true, 'the pending restart does not depend on a flag');

			restartProcess('5.5.3');
			assert.strictEqual(restartFeature.enabled(), true);
			assert.strictEqual(statusOf('restartFeature').state, 'active');
			assert.strictEqual(featureActivationNeedsRestart(), false);
		});

		it('answers a node with nothing to activate with empty lists and no write', () => {
			startProcess('5.5.0', { activatedVersion: '5.5' });
			const written = fs.statSync(STATE_FILE).mtimeMs;
			const response = activateFeatures(SUPER_USER);
			assert.match(response.message, /Nothing to activate/);
			assert.deepStrictEqual(response.activated, []);
			assert.deepStrictEqual(response.restartRequired, []);
			assert.strictEqual(fs.statSync(STATE_FILE).mtimeMs, written);
		});

		it('changes nothing when the file cannot be read, since it may record a later version, and a retry succeeds', () => {
			startProcess('5.5.0', { activatedVersion: '5.4' });
			const feature = register({ name: 'from55', version: '5.5', restartRequired: false });
			assert.strictEqual(getFeatureActivationStatus().activatedVersion, '5.4');
			fs.rmSync(STATE_FILE);
			fs.mkdirSync(STATE_FILE);
			try {
				assert.throws(
					() => activateFeatures(SUPER_USER),
					(error) => {
						assert.strictEqual(error.statusCode, 503);
						assert.ok(!error.message.includes(ROOT), 'the response must not carry the root path');
						return true;
					}
				);
				assert.strictEqual(feature.enabled(), false, 'nothing is published before the value is durable');
				assert.strictEqual(getFeatureActivationStatus().activatedVersion, '5.4');
			} finally {
				fs.rmdirSync(STATE_FILE);
			}
			assert.strictEqual(activateFeatures(SUPER_USER).activatedVersion, '5.5');
			assert.strictEqual(feature.enabled(), true);
		});
	});

	describe('a write that fails', () => {
		// a directory the process cannot create a temporary file in
		const cannotDenyWrites = process.platform === 'win32' || process.getuid?.() === 0;

		it('says nothing was activated only when it read the earlier value back', function () {
			if (cannotDenyWrites) this.skip();
			startProcess('5.5.0', { activatedVersion: '5.4' });
			const feature = register({ name: 'from55', version: '5.5', restartRequired: false });
			assert.strictEqual(feature.enabled(), false);
			fs.chmodSync(ROOT, 0o555);
			try {
				assert.throws(
					() => activateFeatures(SUPER_USER),
					(error) => error.statusCode === 500 && /so nothing was activated/.test(error.message),
					'the earlier value read back: nothing changed'
				);
			} finally {
				fs.chmodSync(ROOT, 0o755);
			}
			// the state a rename leaves when the directory sync after it fails: the retry confirms it
			fs.writeFileSync(STATE_FILE, JSON.stringify({ activatedVersion: '5.5' }));
			assert.strictEqual(feature.enabled(), false, 'nothing is published until the operation succeeds');
			const retry = activateFeatures(SUPER_USER);
			assert.strictEqual(retry.previousActivatedVersion, '5.4', 'the retry reports the transition');
			assert.deepStrictEqual(
				retry.activated.map(({ name }) => name),
				['from55']
			);
			assert.strictEqual(feature.enabled(), true);
		});

		// the record stays readable, but its directory cannot be opened to sync the entry naming it
		const unsyncableRoot = (run) => {
			fs.chmodSync(ROOT, 0o111);
			try {
				run();
			} finally {
				fs.chmodSync(ROOT, 0o755);
			}
		};

		it('says the features are already on when it cannot confirm a record it did not write', function () {
			if (cannotDenyWrites) this.skip();
			startProcess('5.5.0', { activatedVersion: '5.5' });
			const feature = register({ name: 'from55', version: '5.5', restartRequired: false });
			unsyncableRoot(() =>
				assert.throws(
					() => activateFeatures(SUPER_USER),
					(error) => error.statusCode === 500 && /already activated through 5\.5/.test(error.message)
				)
			);
			assert.strictEqual(feature.enabled(), true);
		});

		it('activates nothing and succeeds when it repeats over a record it already confirmed', function () {
			if (cannotDenyWrites) this.skip();
			startProcess('5.5.0', { activatedVersion: '5.4' });
			register({ name: 'from55', version: '5.5', restartRequired: false });
			activateFeatures(SUPER_USER);
			unsyncableRoot(() => assert.deepStrictEqual(activateFeatures(SUPER_USER).activated, []));

			// the same version in a file this process did not put on storage
			const sameBytes = fs.readFileSync(STATE_FILE);
			fs.rmSync(STATE_FILE);
			fs.writeFileSync(STATE_FILE, sameBytes);
			unsyncableRoot(() =>
				assert.throws(
					() => activateFeatures(SUPER_USER),
					(error) => error.statusCode === 500 && /already activated through 5\.5/.test(error.message)
				)
			);
		});

		it('says the features are already on when a running node cannot rewrite a record it lost', function () {
			if (cannotDenyWrites) this.skip();
			startProcess('5.5.0', { activatedVersion: '5.5' });
			const feature = register({ name: 'from55', version: '5.5', restartRequired: false });
			assert.strictEqual(feature.enabled(), true);
			fs.rmSync(STATE_FILE);
			fs.chmodSync(ROOT, 0o555);
			try {
				assert.throws(
					() => activateFeatures(SUPER_USER),
					(error) => error.statusCode === 500 && /already activated through 5\.5/.test(error.message)
				);
			} finally {
				fs.chmodSync(ROOT, 0o755);
			}
			assert.strictEqual(feature.enabled(), true);
		});

		it('never records less than the process already runs with', () => {
			startProcess('5.5.0', { activatedVersion: '5.6' });
			assert.strictEqual(getFeatureActivationStatus().activatedVersion, '5.6');
			fs.rmSync(STATE_FILE);
			activateFeatures(SUPER_USER);
			assert.deepStrictEqual(readStateFile(), { activatedVersion: '5.6' });
		});

		it('refuses to write below a value the file gained after this process read it', () => {
			startProcess('5.5.0', { activatedVersion: '5.4' });
			assert.strictEqual(getFeatureActivationStatus().activatedVersion, '5.4');
			fs.writeFileSync(STATE_FILE, JSON.stringify({ activatedVersion: '5.6' }));
			assert.throws(
				() => activateFeatures(SUPER_USER),
				(error) => error.statusCode === 409 && /records 5\.6/.test(error.message)
			);
			assert.deepStrictEqual(readStateFile(), { activatedVersion: '5.6' });
			assert.strictEqual(getFeatureActivationStatus().activatedVersion, '5.4', 'nothing is published');
		});

		it('stops the start when the version the node came from cannot be recorded', function () {
			if (cannotDenyWrites) this.skip();
			startProcess('5.5.0');
			fs.chmodSync(ROOT, 0o555);
			try {
				assert.throws(
					() => adoptExistingRoot(['5.4.6']),
					/Could not record the version this node is upgrading from in feature-activation\.json/
				);
			} finally {
				fs.chmodSync(ROOT, 0o755);
			}
			assert.strictEqual(getFeatureActivationStatus().activatedVersion, null);
			adoptExistingRoot(['5.4.6']);
			assert.deepStrictEqual(readStateFile(), { activatedVersion: '5.4' }, 'the next start adopts');
		});

		it('writes only under the root the state was read from', () => {
			startProcess('5.5.0', { activatedVersion: '5.6' });
			assert.strictEqual(getFeatureActivationStatus().activatedVersion, '5.6');
			const movedRoot = fs.mkdtempSync(path.join(ROOT, 'moved-root-'));
			env.setProperty(CONFIG_PARAMS.ROOTPATH, movedRoot);
			try {
				assert.strictEqual(activateFeatures(SUPER_USER).activatedVersion, '5.6', 'still the root that was loaded');
				assert.strictEqual(fs.existsSync(path.join(movedRoot, FEATURE_ACTIVATION_FILE)), false);

				adoptExistingRoot(['5.4.6']);
				assert.deepStrictEqual(
					JSON.parse(fs.readFileSync(path.join(movedRoot, FEATURE_ACTIVATION_FILE), 'utf8')),
					{ activatedVersion: '5.4' },
					'the version check reads the root that is current when it runs'
				);
				assert.strictEqual(getFeatureActivationStatus().activatedVersion, '5.4');
				assert.deepStrictEqual(readStateFile(), { activatedVersion: '5.6' }, 'the first root is untouched');
			} finally {
				env.setProperty(CONFIG_PARAMS.ROOTPATH, ROOT);
				fs.rmSync(movedRoot, { recursive: true, force: true });
			}
		});
	});

	describe('explicit configuration', () => {
		it('wins over the gate in both directions', () => {
			startProcess('5.5.0', { activatedVersion: '5.4' });
			let setting;
			const feature = register({
				name: 'liveFeature',
				version: '5.5',
				restartRequired: false,
				configured: () => setting,
			});

			assert.strictEqual(feature.enabled(), false, 'unset follows the gate');
			setting = true;
			assert.strictEqual(feature.enabled(), true, 'configured on before activation');
			assert.deepStrictEqual(
				{ state: statusOf('liveFeature').state, enabled: statusOf('liveFeature').enabled },
				{ state: 'configured', enabled: true }
			);
			assert.deepStrictEqual(activateFeatures(SUPER_USER).restartRequired, []);
			setting = false;
			assert.strictEqual(feature.enabled(), false, 'configured off after activation');
			assert.strictEqual(statusOf('liveFeature').state, 'configured');
			setting = null;
			assert.strictEqual(feature.enabled(), true, 'null defers to the gate, which is now activated');
			assert.strictEqual(statusOf('liveFeature').state, 'active');
		});

		it('a restart-bound feature keeps the setting its process started with', () => {
			startProcess('5.5.0', { activatedVersion: '5.5' });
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

		it('ignores a setting that is not a boolean, or that throws, and the feature follows activation', () => {
			startProcess('5.5.0', { activatedVersion: '5.4' });
			const mistyped = register({ name: 'mistyped', version: '5.5', restartRequired: false, configured: () => 'true' });
			const throwing = register({
				name: 'throwing',
				version: '5.5',
				restartRequired: true,
				configured: () => {
					// a thrown value is never a setting, whatever it is
					throw true;
				},
			});
			const valid = register({ name: 'valid', version: '5.5', restartRequired: false, configured: () => true });

			assert.strictEqual(mistyped.enabled(), false, 'a mistyped "true" must not turn a feature on before activation');
			assert.strictEqual(throwing.enabled(), false);
			assert.strictEqual(valid.enabled(), true, 'control: a boolean setting is honored');
			assert.deepStrictEqual(
				getFeatureActivationStatus().features.map(({ name, state }) => [name, state]),
				[
					['mistyped', 'waiting'],
					['throwing', 'waiting'],
					['valid', 'configured'],
				],
				'status answers for every feature'
			);
			const response = activateFeatures(SUPER_USER);
			assert.deepStrictEqual(
				response.activated.map(({ name }) => name),
				['mistyped', 'throwing']
			);
			assert.strictEqual(mistyped.enabled(), true);
		});
	});

	describe('registry', () => {
		it('rejects a duplicate name, a patch version, a version before the gate and an incomplete definition', () => {
			const valid = { name: 'valid', version: '5.5', description: 'a feature', restartRequired: false };
			registered.push(registerGatedFeature(valid));
			assert.throws(() => registerGatedFeature(valid), /already registered/);
			const invalid = [
				{ ...valid, name: 'patch', version: '5.5.1' },
				{ ...valid, name: 'beforeTheGate', version: '5.4' },
				{ ...valid, name: 'numeric', version: 5.5 },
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
			assert.deepStrictEqual(
				getFeatureActivationStatus().features.map(({ name }) => name),
				['valid'],
				'a rejected definition is not registered'
			);
		});

		it('answers a feature named like an Object.prototype member from the gate', () => {
			startProcess('5.5.0', { activatedVersion: '5.4' });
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

		it('compares versions as numbers', () => {
			startProcess('5.10.0', { activatedVersion: '5.9' });
			const from510 = register({ name: 'from510', version: '5.10', restartRequired: false });
			const from59 = register({ name: 'from59', version: '5.9', restartRequired: false });
			assert.strictEqual(from510.enabled(), false, '5.10 is after 5.9');
			assert.strictEqual(from59.enabled(), true);
			activateFeatures(SUPER_USER);
			assert.strictEqual(from510.enabled(), true);
		});

		it('reports the running version of the package', () => {
			startProcess(undefined, { activatedVersion: '5.5' });
			assert.strictEqual(getFeatureActivationStatus().runningVersion, packageJson.version);
		});
	});

	describe('the startup log line', () => {
		const logger = harperLogger.default ?? harperLogger;
		function linesLogged(run) {
			const lines = [];
			const { notify, error } = logger;
			logger.notify = (...args) => lines.push({ level: 'notify', text: args.join(' ') });
			logger.error = (...args) => lines.push({ level: 'error', text: args.join(' ') });
			try {
				run();
			} finally {
				logger.notify = notify;
				logger.error = error;
			}
			return lines.filter(({ text }) => text.includes(OPERATIONS_ENUM.ACTIVATE_FEATURES));
		}

		it('names the waiting features and the operation, and is absent when nothing is waiting', () => {
			startProcess('5.5.0', { activatedVersion: '5.4' });
			assert.deepStrictEqual(linesLogged(logWaitingFeatures), [], 'no registered feature, no line');

			register({ name: 'waitingFeature', version: '5.5', restartRequired: true });
			let configuredOn = true;
			register({ name: 'configuredFeature', version: '5.5', restartRequired: false, configured: () => configuredOn });
			const [line, ...others] = linesLogged(logWaitingFeatures);
			assert.deepStrictEqual(others, []);
			assert.strictEqual(line.level, 'notify');
			assert.match(
				line.text,
				/^1 feature\(s\) of 5\.5\.0 are waiting on activation \(activated version 5\.4\): waitingFeature\./
			);

			activateFeatures(SUPER_USER);
			assert.deepStrictEqual(
				linesLogged(logWaitingFeatures),
				[],
				'a feature waiting on a restart is not waiting on activation'
			);
		});

		it('is an error when the activated version is unknown', () => {
			startProcess('5.6.0');
			register({ name: 'from55', version: '5.5', restartRequired: false });
			const [line] = linesLogged(logWaitingFeatures);
			assert.strictEqual(line.level, 'error');
			assert.match(line.text, /unknown \(feature-activation\.json is missing\)/);
		});
	});

	describe('worker threads', () => {
		const { startWorker } = require('#src/server/threads/manageThreads');
		const FIXTURE = path.join(__dirname, 'featureActivationWorker-fixture.cjs');
		const workers = [];

		function spawn() {
			return new Promise((resolve, reject) => {
				const worker = startWorker(FIXTURE, {
					name: 'feature-activation-test',
					autoRestart: false,
					onStarted(spawned) {
						const nextReport = () =>
							new Promise((answer) => {
								const onMessage = ({ type, ...report }) => {
									if (type !== 'feature-activation-report') return;
									spawned.off('message', onMessage);
									answer(report);
								};
								spawned.on('message', onMessage);
							});
						const ask = () => {
							const answer = nextReport();
							spawned.postMessage({ type: 'feature-activation-ask' });
							return answer;
						};
						nextReport().then((report) => resolve({ report, ask }));
						spawned.once('error', reject);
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
			startProcess('5.5.0', { activatedVersion: '5.4' });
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
				activatedVersion: getFeatureActivationStatus().activatedVersion,
				workerLive: live.enabled(),
				workerRestartBound: restartBound.enabled(),
				workerOverridden: overridden.enabled(),
			});

			const first = await spawn();
			assert.deepStrictEqual(first.report, mainAnswers());
			assert.deepStrictEqual(first.report, {
				activatedVersion: '5.4',
				workerLive: false,
				workerRestartBound: false,
				workerOverridden: false,
			});

			activateFeatures(SUPER_USER);
			// what a worker reading its own configuration at spawn would now see
			setting = true;
			const afterActivation = {
				activatedVersion: '5.5',
				workerLive: true,
				workerRestartBound: false,
				workerOverridden: false,
			};
			assert.deepStrictEqual(mainAnswers(), afterActivation);
			assert.deepStrictEqual(await first.ask(), afterActivation, 'a running worker reads the shared live value');

			const second = await spawn();
			assert.deepStrictEqual(
				second.report,
				afterActivation,
				'a worker spawned after the activation gets the answers the process started with'
			);
		});

		it('hand a worker the answers of the thread that spawns it', () => {
			startProcess('5.5.0', { activatedVersion: '5.5' });
			register({ name: 'restartBound', version: '5.5', restartRequired: true });
			register({ name: 'liveOnly', version: '5.5', restartRequired: false });
			register({ name: 'configuredOff', version: '5.5', restartRequired: true, configured: () => false });
			const data = getFeatureActivationWorkerData();
			assert.deepStrictEqual(data.resolved, { restartBound: true, configuredOff: false }, 'restart-bound answers only');
			assert.ok(data.live instanceof SharedArrayBuffer);
			assert.strictEqual(new Int32Array(structuredClone(data).live)[0], 5 * 0x10000 + 5);
		});
	});
});
