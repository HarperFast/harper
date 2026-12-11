const assert = require('node:assert');
const resourcesComponent = require('#src/resources/Resources');
const { Resources } = resourcesComponent;
const { ErrorResource } = require('#src/resources/ErrorResource');

// might want to enable an iteration with NATS being assigned as a source
describe('Global resources map', () => {
	before(() => {
		if (!resourcesComponent.resources) {
			resourcesComponent.resetResources();
		}
	});
	it('Verify that resources is available through external variables', async function () {
		const { resources } = resourcesComponent;
		assert.strictEqual(server.resources, resources);
		assert.ok(resources instanceof Map);
		assert.strictEqual(typeof resources.getMatch, 'function');
		assert.strictEqual(typeof resources.set, 'function');
	});
	it('Verify that we can add and match resources through external variables', async function () {
		let testResource = {
			name: 'testResource',
		};
		server.resources.set(testResource.name, testResource);
		assert.strictEqual(server.resources.getMatch(testResource.name).Resource, testResource);
		assert.strictEqual(server.resources.getMatch('nonExistentResource'), undefined);

		server.resources.set('testLimitedExport', testResource, { 'limited': true, 'not-this': false });
		assert.strictEqual(server.resources.getMatch('testLimitedExport/3', 'limited').Resource, testResource);
		assert.strictEqual(server.resources.getMatch('testLimitedExport/3', 'not-this'), undefined);
	});
});

describe('Resources path-conflict detection', () => {
	function makeTableResource(databaseName, tableName, storePath) {
		return class TableStub {
			static databaseName = databaseName;
			static tableName = tableName;
			static primaryStore = { path: storePath };
		};
	}

	class PlainResource {}
	class ReservedResource {
		static reservedPath = true;
	}

	let resources;
	beforeEach(() => {
		resources = new Resources();
	});

	describe('static paths (set)', () => {
		it('conflicts when the same logical table comes from different store paths (base then branch)', () => {
			const BaseItem = makeTableResource('data', 'Item', '/db/data');
			const BranchItem = makeTableResource('data', 'Item', '/db/`branches`/preview/data');

			resources.set('Item', BaseItem);
			resources.set('Item', BranchItem);

			const entry = resources.get('Item');
			assert.ok(entry.Resource instanceof ErrorResource);
			assert.strictEqual(entry.Resource.isError, true);
			assert.strictEqual(entry.Resource.error.statusCode, 500);
			assert.strictEqual(entry.Resource.error.message, 'Conflicting paths for Item');
		});

		it('conflicts regardless of registration order (branch then base, or two distinct branches)', () => {
			const BaseItem = makeTableResource('data', 'Item', '/db/data');
			const BranchA = makeTableResource('data', 'Item', '/db/`branches`/preview-a/data');
			const BranchB = makeTableResource('data', 'Item', '/db/`branches`/preview-b/data');

			resources.set('Item', BranchA);
			resources.set('Item', BaseItem);
			assert.ok(resources.get('Item').Resource instanceof ErrorResource);
			assert.strictEqual(resources.get('Item').Resource.error.message, 'Conflicting paths for Item');

			resources.set('BranchItem', BranchA);
			resources.set('BranchItem', BranchB);
			assert.ok(resources.get('BranchItem').Resource instanceof ErrorResource);
			assert.strictEqual(resources.get('BranchItem').Resource.error.message, 'Conflicting paths for BranchItem');
		});

		it('keeps the conflict ErrorResource visible to all protocols even if the conflicting registration disables one', () => {
			const BaseItem = makeTableResource('data', 'Item', '/db/data');
			const BranchItem = makeTableResource('data', 'Item', '/db/`branches`/preview/data');

			resources.set('Item', BaseItem, { rest: true });
			resources.set('Item', BranchItem, { rest: false, mqtt: true });

			const match = resources.getMatch('Item', 'rest');
			assert.ok(match, 'conflict ErrorResource must remain reachable for REST');
			assert.ok(match.Resource instanceof ErrorResource);
		});

		it('keeps same-class re-registration idempotent', () => {
			const BaseItem = makeTableResource('data', 'Item', '/db/data');

			resources.set('Item', BaseItem);
			resources.set('Item', BaseItem);

			assert.strictEqual(resources.get('Item').Resource, BaseItem);
		});

		it('allows a subclass sharing the same logical table and store path to replace the table route', () => {
			const BaseItem = makeTableResource('data', 'Item', '/db/data');
			class CustomItem extends BaseItem {}

			resources.set('Item', BaseItem);
			resources.set('Item', CustomItem);

			assert.strictEqual(resources.get('Item').Resource, CustomItem);
		});

		it('does not allow a later plain Resource to clear an ErrorResource without force', () => {
			const BaseItem = makeTableResource('data', 'Item', '/db/data');
			const BranchItem = makeTableResource('data', 'Item', '/db/`branches`/preview/data');

			resources.set('Item', BaseItem);
			resources.set('Item', BranchItem);
			const conflictError = resources.get('Item').Resource;
			assert.ok(conflictError instanceof ErrorResource);

			const versionAfterConflict = resources.registrationVersion;
			resources.set('Item', PlainResource, { rest: false });

			const entry = resources.get('Item');
			assert.strictEqual(entry.Resource, conflictError);
			assert.strictEqual(entry.Resource.error.message, 'Conflicting paths for Item');
			assert.strictEqual(resources.getMatch('Item', 'rest').Resource, conflictError);
			assert.strictEqual(resources.registrationVersion, versionAfterConflict);
		});

		it('preserves an explicit ErrorResource against a later plain Resource without force', () => {
			const loadError = new ErrorResource(new Error('component failed to load'));
			resources.set('broken', loadError);
			resources.set('broken', PlainResource);

			assert.strictEqual(resources.get('broken').Resource, loadError);
			assert.strictEqual(resources.get('broken').Resource.error.message, 'component failed to load');
		});

		it('allows force=true to override both store-path conflicts and sticky ErrorResources', () => {
			const BaseItem = makeTableResource('data', 'Item', '/db/data');
			const BranchItem = makeTableResource('data', 'Item', '/db/`branches`/preview/data');

			resources.set('Item', BaseItem);
			resources.set('Item', BranchItem, undefined, true);
			assert.strictEqual(resources.get('Item').Resource, BranchItem);

			resources.set('Item', BaseItem);
			assert.ok(resources.get('Item').Resource instanceof ErrorResource);

			resources.set('Item', PlainResource, undefined, true);
			assert.strictEqual(resources.get('Item').Resource, PlainResource);
		});
	});

	describe('parameterised paths (setParamRoute)', () => {
		it('conflicts when the same logical table comes from different store paths', () => {
			const BaseItem = makeTableResource('data', 'Item', '/db/data');
			const BranchA = makeTableResource('data', 'Item', '/db/`branches`/preview-a/data');
			const BranchB = makeTableResource('data', 'Item', '/db/`branches`/preview-b/data');

			resources.set('/pitems/:id', BaseItem);
			resources.set('/pitems/:id', BranchA);
			const baseVsBranch = resources.getMatch('pitems/42');
			assert.ok(baseVsBranch.Resource instanceof ErrorResource);
			assert.strictEqual(baseVsBranch.Resource.error.statusCode, 500);
			assert.strictEqual(baseVsBranch.Resource.error.message, 'Conflicting paths for pitems/:id');

			resources.set('/branched/:id', BranchA);
			resources.set('/branched/:id', BranchB);
			const branchVsBranch = resources.getMatch('branched/42');
			assert.ok(branchVsBranch.Resource instanceof ErrorResource);
			assert.strictEqual(branchVsBranch.Resource.error.message, 'Conflicting paths for branched/:id');
		});

		it('keeps a parameterised conflict ErrorResource visible to all protocols even if the conflicting registration disables one', () => {
			const BaseItem = makeTableResource('data', 'Item', '/db/data');
			const BranchItem = makeTableResource('data', 'Item', '/db/`branches`/preview/data');

			resources.set('/pitems/:id', BaseItem, { rest: true });
			resources.set('/pitems/:id', BranchItem, { rest: false, mqtt: true });

			const match = resources.getMatch('pitems/42', 'rest');
			assert.ok(match, 'parameterised conflict ErrorResource must remain reachable for REST');
			assert.ok(match.Resource instanceof ErrorResource);
		});

		it('keeps same-class re-registration idempotent, including reserved paths', () => {
			const BranchA = makeTableResource('data', 'Item', '/db/`branches`/preview-a/data');

			resources.set('/pitems/:id', BranchA);
			resources.set('/pitems/:id', BranchA);
			assert.strictEqual(resources.getMatch('pitems/1').Resource, BranchA);

			resources.set('/v1/items/:id', ReservedResource);
			resources.set('/v1/items/:id', ReservedResource);
			assert.strictEqual(resources.getMatch('v1/items/1').Resource, ReservedResource);
		});

		it('conflicts when a plain Resource overwrites a reserved parameterised path', () => {
			resources.set('/v1/items/:id', ReservedResource);
			resources.set('/v1/items/:id', PlainResource);

			const match = resources.getMatch('v1/items/1');
			assert.ok(match.Resource instanceof ErrorResource);
			assert.strictEqual(match.Resource.error.message, 'Conflicting paths for v1/items/:id');
		});

		it('allows a subclass sharing the same logical table and store path on a parameterised route', () => {
			const BranchA = makeTableResource('data', 'Item', '/db/`branches`/preview-a/data');
			class CustomBranchItem extends BranchA {}

			resources.set('/pitems/:id', BranchA);
			resources.set('/pitems/:id', CustomBranchItem);

			assert.strictEqual(resources.getMatch('pitems/1').Resource, CustomBranchItem);
		});

		it('does not allow a later plain Resource to clear a parameterised ErrorResource without force', () => {
			const BranchA = makeTableResource('data', 'Item', '/db/`branches`/preview-a/data');
			const BranchB = makeTableResource('data', 'Item', '/db/`branches`/preview-b/data');

			resources.set('/pitems/:id', BranchA);
			resources.set('/pitems/:id', BranchB);
			const conflictError = resources.getMatch('pitems/1').Resource;
			assert.ok(conflictError instanceof ErrorResource);

			const versionAfterConflict = resources.registrationVersion;
			resources.set('/pitems/:id', PlainResource, { rest: false });

			const match = resources.getMatch('pitems/1', 'rest');
			assert.ok(match, 'sticky ErrorResource must remain reachable for REST');
			assert.strictEqual(match.Resource, conflictError);
			assert.strictEqual(resources.registrationVersion, versionAfterConflict);
		});

		it('allows force=true to override conflicts and sticky ErrorResources on parameterised paths', () => {
			const BranchA = makeTableResource('data', 'Item', '/db/`branches`/preview-a/data');
			const BranchB = makeTableResource('data', 'Item', '/db/`branches`/preview-b/data');

			resources.set('/pitems/:id', BranchA);
			resources.set('/pitems/:id', BranchB, undefined, true);
			assert.strictEqual(resources.getMatch('pitems/1').Resource, BranchB);

			resources.set('/pitems/:id', BranchA);
			assert.ok(resources.getMatch('pitems/1').Resource instanceof ErrorResource);

			resources.set('/pitems/:id', PlainResource, undefined, true);
			assert.strictEqual(resources.getMatch('pitems/1').Resource, PlainResource);
		});
	});
});
