'use strict';

const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { Worker } = require('node:worker_threads');
const YAML = require('yaml');
const testUtils = require('../testUtils.js');
testUtils.preTestPrep();

const { OPERATIONS_ENUM } = require('#src/utility/hdbTerms');
const { packageJson } = require('#src/utility/packageUtils');
const { getRootConfigFilePath, initConfig } = require('#src/config/configUtils');
const { chooseOperation, processLocalTransaction } = require('#src/server/serverHelpers/serverUtilities');
const status = require('#src/server/status/index');
const { resetRestartNeeded } = require('#src/components/requestRestart');
const { registerGatedFeature, resetFeatureActivationForTests } = require('#src/upgrade/featureActivation');

const CONFIG_FILE = getRootConfigFilePath();
const RUNNING_MINOR = packageJson.version.split('.').slice(0, 2).join('.');
const [RUNNING_MAJOR, RUNNING_MINOR_NUMBER] = RUNNING_MINOR.split('.').map(Number);
const PREVIOUS_MINOR =
	RUNNING_MINOR_NUMBER > 0 ? `${RUNNING_MAJOR}.${RUNNING_MINOR_NUMBER - 1}` : `${RUNNING_MAJOR - 1}.0`;

const role = (permission) => ({ active: true, username: 'someone', role: { role: 'a_role', permission } });
const SUPER_USER = role({ super_user: true });
const TABLE_USER = role({
	super_user: false,
	dev: { tables: { dog: { read: true, insert: true, update: true, delete: true, attribute_permissions: [] } } },
});
const LISTED_USER = role({
	...TABLE_USER.role.permission,
	operations: [OPERATIONS_ENUM.ACTIVATE_FEATURES, OPERATIONS_ENUM.GET_STATUS],
});

const dispatch = (hdb_user) => {
	const body = { operation: OPERATIONS_ENUM.ACTIVATE_FEATURES, hdb_user };
	return processLocalTransaction({ body }, chooseOperation(body));
};

describe('activate_features through operation dispatch', () => {
	let baseConfig;
	const registered = [];
	const register = (name, restartRequired) => {
		const feature = registerGatedFeature({
			name,
			version: RUNNING_MINOR,
			description: `test ${name}`,
			restartRequired,
		});
		registered.push(feature);
		return feature;
	};
	const settingInFile = () => YAML.parse(fs.readFileSync(CONFIG_FILE, 'utf8')).rollbackVersion;
	function startProcess(rollbackVersion) {
		fs.writeFileSync(
			CONFIG_FILE,
			rollbackVersion === undefined ? baseConfig : `${baseConfig.trimEnd()}\nrollbackVersion: '${rollbackVersion}'\n`
		);
		initConfig(true);
		resetFeatureActivationForTests();
	}

	before(async () => {
		await testUtils.ensureSystemTables();
		baseConfig = fs.readFileSync(CONFIG_FILE, 'utf8');
	});

	afterEach(() => {
		for (const feature of registered.splice(0)) feature.unregister();
	});

	after(() => {
		startProcess(undefined);
	});

	it('is refused for a non-super-user, and for a role whose operations list names it', async () => {
		startProcess(PREVIOUS_MINOR);
		const feature = register('refusedFeature', false);
		for (const [who, hdb_user] of Object.entries({ 'a table role': TABLE_USER, 'a role that lists it': LISTED_USER })) {
			await assert.rejects(
				async () => dispatch(hdb_user),
				(error) => {
					assert.strictEqual(error.statusCode, 403, who);
					return true;
				}
			);
		}
		assert.strictEqual(feature.enabled(), false);
		assert.strictEqual(settingInFile(), PREVIOUS_MINOR);
		// the listed role's other grant is honored, so the refusal above is not the role being unusable
		assert.strictEqual(
			chooseOperation({ operation: OPERATIONS_ENUM.GET_STATUS, hdb_user: LISTED_USER }).name,
			status.get.name
		);
	});

	it('removes the setting for a super-user, and get_status reports each step', async () => {
		resetRestartNeeded();
		startProcess(PREVIOUS_MINOR);
		const liveFeature = register('statusLive', false);
		register('statusRestartBound', true);
		const statesOf = ({ features }) => Object.fromEntries(features.map(({ name, state }) => [name, state]));

		let summary = await status.get({});
		assert.deepStrictEqual(Object.keys(summary.featureActivation), ['runningVersion', 'rollbackVersion', 'features']);
		assert.strictEqual(summary.featureActivation.runningVersion, packageJson.version);
		assert.strictEqual(summary.featureActivation.rollbackVersion, PREVIOUS_MINOR);
		// analyticsHistory is this build's own, registered by the dispatcher's import
		assert.deepStrictEqual(statesOf(summary.featureActivation), {
			analyticsHistory: 'held',
			statusLive: 'held',
			statusRestartBound: 'held',
		});
		assert.strictEqual(summary.restartRequired, false);

		const response = await dispatch(SUPER_USER);
		assert.deepStrictEqual(Object.keys(response), ['message', 'runningVersion', 'activated', 'restartRequired']);
		assert.deepStrictEqual(
			response.activated.map(({ name }) => name),
			['analyticsHistory', 'statusLive', 'statusRestartBound']
		);
		assert.deepStrictEqual(response.restartRequired, ['statusRestartBound']);
		assert.strictEqual(liveFeature.enabled(), true);
		assert.strictEqual(settingInFile(), undefined);

		summary = await status.get({});
		assert.strictEqual(summary.featureActivation.rollbackVersion, null);
		assert.deepStrictEqual(statesOf(summary.featureActivation), {
			analyticsHistory: 'active',
			statusLive: 'active',
			statusRestartBound: 'restart-pending',
		});
		assert.strictEqual(summary.restartRequired, true, 'a restart-bound feature is pending');

		// what a restart of every worker does to the component restart flag
		resetRestartNeeded();
		assert.strictEqual((await status.get({})).restartRequired, true, 'still pending: the process has not restarted');

		initConfig(true);
		resetFeatureActivationForTests();
		summary = await status.get({});
		assert.deepStrictEqual(statesOf(summary.featureActivation), {
			analyticsHistory: 'active',
			statusLive: 'active',
			statusRestartBound: 'active',
		});
		assert.strictEqual(summary.restartRequired, false);
	});

	it('answers a node with no setting without changing it', async () => {
		startProcess(undefined);
		const feature = register('alreadyOn', true);
		const response = await dispatch(SUPER_USER);
		assert.match(response.message, /rollbackVersion is not set/);
		assert.deepStrictEqual(response.activated, []);
		assert.strictEqual(feature.enabled(), true);
		assert.strictEqual((await status.get({})).featureActivation.rollbackVersion, null);
	});

	it('sends a request that arrives on a worker thread to the main thread', async function () {
		this.timeout(30000);
		const worker = new Worker(path.join(__dirname, 'activateRoutingWorker-fixture.cjs'), {
			workerData: { mainThreadOperations: [] },
		});
		try {
			const result = await new Promise((resolve, reject) => {
				worker.on('error', reject);
				worker.on('message', resolve);
			});
			assert.deepStrictEqual(result.sent, [{ threadId: 0, operation: OPERATIONS_ENUM.ACTIVATE_FEATURES }]);
			assert.strictEqual(
				result.forwardedOnce,
				true,
				'a request main sent back is run where it lands, not forwarded again'
			);
		} finally {
			await worker.terminate();
		}
	});
});
