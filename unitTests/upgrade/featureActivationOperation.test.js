'use strict';

const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const testUtils = require('../testUtils.js');
testUtils.preTestPrep();

const env = require('#src/utility/environment/environmentManager');
const { CONFIG_PARAMS, OPERATIONS_ENUM } = require('#src/utility/hdbTerms');
const { packageJson } = require('#src/utility/packageUtils');
const { chooseOperation, processLocalTransaction } = require('#src/server/serverHelpers/serverUtilities');
const status = require('#src/server/status/index');
const { resetRestartNeeded } = require('#src/components/requestRestart');
const { databases } = require('#src/resources/databases');
const hdbInfoController = require('#src/dataLayer/hdbInfoController');
const {
	FEATURE_ACTIVATION_FILE,
	registerGatedFeature,
	resetFeatureActivationForTests,
} = require('#src/upgrade/featureActivation');

const ROOT = env.get(CONFIG_PARAMS.ROOTPATH);
const STATE_FILE = path.join(ROOT, FEATURE_ACTIVATION_FILE);
const RUNNING_MINOR = packageJson.version.split('.').slice(0, 2).join('.');
const [RUNNING_MAJOR, RUNNING_MINOR_NUMBER] = RUNNING_MINOR.split('.').map(Number);
const PREVIOUS_MINOR = `${RUNNING_MAJOR}.${RUNNING_MINOR_NUMBER - 1}`;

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

function startProcess(activatedVersion) {
	if (activatedVersion === undefined) fs.rmSync(STATE_FILE, { force: true });
	else fs.writeFileSync(STATE_FILE, JSON.stringify({ activatedVersion }));
	resetFeatureActivationForTests();
}

const dispatch = (hdb_user) => {
	const body = { operation: OPERATIONS_ENUM.ACTIVATE_FEATURES, hdb_user };
	return processLocalTransaction({ body }, chooseOperation(body));
};

describe('activate_features through operation dispatch', () => {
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

	before(async () => {
		await testUtils.ensureSystemTables();
	});

	afterEach(() => {
		for (const feature of registered.splice(0)) feature.unregister();
	});

	after(() => {
		fs.rmSync(STATE_FILE, { force: true });
		resetFeatureActivationForTests();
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
		assert.deepStrictEqual(JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')), { activatedVersion: PREVIOUS_MINOR });
		// the listed role's other grant is honored, so the refusal above is not the role being unusable
		assert.strictEqual(
			chooseOperation({ operation: OPERATIONS_ENUM.GET_STATUS, hdb_user: LISTED_USER }).name,
			status.get.name
		);
	});

	it('activates for a super-user, and get_status reports each step', async () => {
		resetRestartNeeded();
		startProcess(PREVIOUS_MINOR);
		const liveFeature = register('statusLive', false);
		register('statusRestartBound', true);
		const statesOf = ({ features }) => Object.fromEntries(features.map(({ name, state }) => [name, state]));

		let summary = await status.get({});
		assert.strictEqual(summary.featureActivation.runningVersion, packageJson.version);
		assert.strictEqual(summary.featureActivation.activatedVersion, PREVIOUS_MINOR);
		assert.deepStrictEqual(statesOf(summary.featureActivation), {
			statusLive: 'waiting',
			statusRestartBound: 'waiting',
		});
		assert.strictEqual(summary.restartRequired, false);

		const response = await dispatch(SUPER_USER);
		assert.strictEqual(response.activatedVersion, RUNNING_MINOR);
		assert.strictEqual(response.previousActivatedVersion, PREVIOUS_MINOR);
		assert.deepStrictEqual(
			response.activated.map(({ name }) => name),
			['statusLive', 'statusRestartBound']
		);
		assert.deepStrictEqual(response.restartRequired, ['statusRestartBound']);
		assert.strictEqual(liveFeature.enabled(), true);

		summary = await status.get({});
		assert.strictEqual(summary.featureActivation.activatedVersion, RUNNING_MINOR);
		assert.deepStrictEqual(statesOf(summary.featureActivation), {
			statusLive: 'active',
			statusRestartBound: 'restart-pending',
		});
		assert.strictEqual(summary.restartRequired, true, 'a restart-bound feature is pending');

		// what a restart of every worker does to the component restart flag
		resetRestartNeeded();
		assert.strictEqual((await status.get({})).restartRequired, true, 'still pending: the process has not restarted');

		resetFeatureActivationForTests();
		summary = await status.get({});
		assert.deepStrictEqual(statesOf(summary.featureActivation), { statusLive: 'active', statusRestartBound: 'active' });
		assert.strictEqual(summary.restartRequired, false);
	});

	it('reports an unknown activated version as null with its reason', async () => {
		startProcess(undefined);
		const { featureActivation } = await status.get({});
		assert.strictEqual(featureActivation.activatedVersion, null);
		assert.strictEqual(featureActivation.unknownReason, 'missing');
	});
});

describe('the version check adopts an existing root before it stamps the running version', () => {
	const infoTable = () => databases.system.hdb_info;
	let savedRecords;

	async function replaceInfoRecords(versions) {
		for await (const record of infoTable().search([])) await infoTable().delete(record.info_id);
		for (const [index, version] of versions.entries()) {
			await infoTable().put({ info_id: index + 1, data_version_num: version, hdb_version_num: version });
		}
	}
	async function infoVersions() {
		const records = [];
		for await (const record of infoTable().search([])) records.push(record);
		return records.sort((a, b) => a.info_id - b.info_id).map((record) => record.data_version_num);
	}

	before(async () => {
		await testUtils.ensureSystemTables();
		savedRecords = [];
		for await (const record of infoTable().search([])) savedRecords.push({ ...record });
	});

	after(async () => {
		for await (const record of infoTable().search([])) await infoTable().delete(record.info_id);
		for (const record of savedRecords) await infoTable().put(record);
		fs.rmSync(STATE_FILE, { force: true });
		resetFeatureActivationForTests();
	});

	it('records the version the node came from before anything stamps the running one', async () => {
		// fixed releases from before the gate: a first adoption is a history that never reached 5.5
		await replaceInfoRecords(['5.3.1', '5.4.6']);
		startProcess(undefined);

		const upgradeNeeded = await hdbInfoController.getVersionUpdateInfo();

		assert.deepStrictEqual(JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')), { activatedVersion: '5.4' });
		// with no directive to run the check stamps the version itself; with one, bin/upgrade.ts does, later
		const stamped = (await infoVersions()).at(-1);
		assert.strictEqual(stamped, upgradeNeeded ? '5.4.6' : packageJson.version);
	});

	it('leaves a root already stamped at the running version unknown when its file is gone', async () => {
		await replaceInfoRecords([`${PREVIOUS_MINOR}.6`, packageJson.version]);
		startProcess(undefined);

		await hdbInfoController.getVersionUpdateInfo();

		assert.strictEqual(fs.existsSync(STATE_FILE), false);
	});
});
