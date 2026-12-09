'use strict';

const assert = require('node:assert');
const testUtils = require('../testUtils.js');
testUtils.preTestPrep();

const { databases } = require('#src/resources/databases');
const { recordAction } = require('#src/resources/analytics/write');
const { waitFor } = require('../waitFor.js');
const directivesController = require('#src/upgrade/directives/directivesController');
const { UpgradeObject } = require('#src/upgrade/UpgradeObjects');

const attributeNames = (Table) => Table.attributes.map((attribute) => attribute.name);
const registerAttributesOf540 = () =>
	directivesController
		.getDirectiveByVersion('5.4.0')
		.async_functions.find((fn) => fn.name === 'registerSystemSchemaAttributes');

describe('5.4.0 directive: system-table attributes added after the table was created (harper#2659)', () => {
	before(async () => {
		await testUtils.ensureSystemTables();
	});

	// First: a registration before it would put back what the writer's declaration removed, hiding a disagreement.
	it('adds nothing to a table the analytics writer has declared since the catalog was made', async () => {
		const metric = `schema-attributes-${process.pid}`;
		recordAction(1, metric);
		await waitFor(() => {
			for (const { value } of databases.system.hdb_raw_analytics.primaryStore.getRange({
				start: false,
				end: Infinity,
			})) {
				if (value?.metrics?.some((entry) => entry.metric === metric)) return true;
			}
			return false;
		}, 10_000);

		assert.deepStrictEqual(await registerAttributesOf540()(), []);
	});

	it('runs on every upgrade from a release before 5.4.0', () => {
		for (const from of ['5.1.24', '5.2.15', '5.3.3']) {
			assert.ok(directivesController.getVersionsForUpgrade(new UpgradeObject(from, '5.4.0')).includes('5.4.0'), from);
		}
		assert.ok(!directivesController.getVersionsForUpgrade(new UpgradeObject('5.4.0', '5.4.1')).includes('5.4.0'));
	});

	it('registers activated_from on an hdb_deployment table created without it, indexed as a fresh install has it', async () => {
		await databases.system.hdb_deployment.removeAttributes(['activated_from']);
		assert.ok(!attributeNames(databases.system.hdb_deployment).includes('activated_from'));

		const registerAttributes = registerAttributesOf540();
		const registered = await registerAttributes();

		assert.deepStrictEqual(registered, ['hdb_deployment.activated_from']);
		const Table = databases.system.hdb_deployment;
		const activatedFrom = Table.attributes.find((attribute) => attribute.name === 'activated_from');
		assert.ok(activatedFrom?.indexed, 'indexed, like the legacy-form attribute a fresh install creates');

		const deploymentId = `upgrade-2659-${process.pid}`;
		await Table.put({ deployment_id: deploymentId, project: 'p', activated_from: 'staged-build' });
		const found = [];
		for await (const row of Table.search([{ attribute: 'activated_from', value: 'staged-build' }])) {
			found.push(row.deployment_id);
		}
		assert.deepStrictEqual(found, [deploymentId]);
		await Table.delete(deploymentId);
	});

	it('changes nothing on a table that already has every attribute', async () => {
		const registerAttributes = registerAttributesOf540();
		assert.deepStrictEqual(await registerAttributes(), []);
	});
});

describe('5.5.0 directive: system-table attributes added since 5.4.0', () => {
	const registerAttributesOf550 = () =>
		directivesController
			.getDirectiveByVersion('5.5.0')
			.async_functions.find((fn) => fn.name === 'registerSystemSchemaAttributes');

	before(async () => {
		await testUtils.ensureSystemTables();
	});

	it('runs on an upgrade from 5.4 and not on one that starts at 5.5.0', () => {
		assert.ok(directivesController.getVersionsForUpgrade(new UpgradeObject('5.4.3', '5.5.0')).includes('5.5.0'));
		assert.ok(!directivesController.getVersionsForUpgrade(new UpgradeObject('5.5.0', '5.5.1')).includes('5.5.0'));
	});

	it('registers license on an hdb_license table created without it, unindexed as a fresh install has it', async () => {
		await databases.system.hdb_license.removeAttributes(['license']);
		assert.ok(!attributeNames(databases.system.hdb_license).includes('license'));

		assert.deepStrictEqual(await registerAttributesOf550()(), ['hdb_license.license']);

		const license = databases.system.hdb_license.attributes.find((attribute) => attribute.name === 'license');
		assert.ok(license);
		assert.ok(!license.indexed);
	});
});
