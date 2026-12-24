require('../testUtils');
const assert = require('assert');
const { setupTestDBPath } = require('../testUtils');
const { table } = require('#src/resources/databases');
const { RequestTarget } = require('#src/resources/RequestTarget');
const { Resource } = require('#src/resources/Resource');
const { transaction } = require('#src/resources/transaction');
const { GenericTrackedObject } = require('#src/resources/tracked');
const { setMainIsWorker } = require('#src/server/threads/manageThreads');
const { waitFor } = require('../waitFor');
// might want to enable an iteration with NATS being assigned as a source
describe('Permissions through Resource API', () => {
	let TestTable, restricted_user, authorized_role, attribute_authorized_role;
	before(async function () {
		setupTestDBPath();
		setMainIsWorker(true); // TODO: Should be default until changed
		let RelatedTable = table({
			table: 'RelatedTestTable',
			database: 'test',
			attributes: [
				{ name: 'id', isPrimaryKey: true },
				{ name: 'name', indexed: true },
			],
		});
		TestTable = table({
			table: 'TestTable',
			database: 'test',
			attributes: [
				{ name: 'id', isPrimaryKey: true },
				{ name: 'name', indexed: true },
				{ name: 'prop1' },
				{ name: 'relatedId' },
				{ name: 'related', relationship: { from: 'relatedId' }, definition: { tableClass: RelatedTable } },
			],
		});
		for (let i = 0; i < 10; i++) {
			await RelatedTable.put({ id: 'related-id-' + i, name: 'related name-' + i });
			await TestTable.put({
				id: 'id-' + i,
				name: i > 0 ? 'name-' + i : null,
				prop1: 'test',
				relatedId: 'related-id-' + i,
			});
		}
		restricted_user = {
			role: {
				permission: {
					test: {
						tables: {
							TestTable: {
								read: false,
								insert: false,
								update: false,
								delete: false,
							},
						},
					},
				},
			},
		};
		authorized_role = {
			role: {
				permission: {
					test: {
						tables: {
							TestTable: {
								read: true,
								insert: false,
								update: false,
								delete: false,
								attribute_permissions: [],
							},
						},
					},
				},
			},
		};
		attribute_authorized_role = {
			role: {
				permission: {
					test: {
						tables: {
							TestTable: {
								read: true,
								insert: true,
								update: true,
								delete: true,
								attribute_permissions: [
									{
										attribute_name: 'name',
										read: true,
										insert: true,
										update: true,
									},
									{
										attribute_name: 'related',
										read: true,
										insert: true,
										update: true,
									},
								],
							},
							RelatedTestTable: {
								read: true,
								insert: true,
								update: true,
								delete: true,
								attribute_permissions: [
									{
										attribute_name: 'id',
										read: true,
										insert: true,
										update: true,
									},
								],
							},
						},
					},
				},
			},
		};
	});
	it('Can not get without permission', async function () {
		let caught_error;
		try {
			await TestTable.get('id-2', {
				user: restricted_user,
				authorize: true,
			});
		} catch (error) {
			caught_error = error;
		}
		assert(caught_error.message.includes('Unauthorized access'));
	});
	it('loadAsInstance=false get settles an async allowRead before returning a delegated search', async function () {
		class DeniedGet extends TestTable {
			static loadAsInstance = false;
			async allowRead() {
				await new Promise((resolve) => setTimeout(resolve, 5));
				return false;
			}
			get(target) {
				return this.search(target);
			}
		}
		class DeniedEnvelopeGet extends DeniedGet {
			get(target) {
				return { headers: { 'X-Envelope': 'true' }, data: this.search(target) };
			}
		}
		class AllowedGet extends DeniedGet {
			async allowRead() {
				return true;
			}
		}
		const context = () => ({ user: authorized_role, authorize: true });
		for (const Denied of [DeniedGet, DeniedEnvelopeGet]) {
			await assert.rejects(
				Denied.get(new RequestTarget('?name=name-1'), context()),
				(error) => error.constructor.name === 'AccessViolation' && error.statusCode === 403,
				Denied.name
			);
		}
		const ids = [];
		for await (const record of await AllowedGet.get(new RequestTarget('?name=name-1'), context())) ids.push(record.id);
		assert.deepStrictEqual(ids, ['id-1']);
	});
	it('only loadAsInstance=false get inspects its result for a pending search authorization', async function () {
		let reads = 0;
		const result = {
			get [Symbol.for('harper.searchAuthorization')]() {
				reads++;
				return undefined;
			},
		};
		class DefaultModeGet extends TestTable {
			async get() {
				return result;
			}
		}
		class FalseModeGet extends DefaultModeGet {
			static loadAsInstance = false;
		}
		assert.strictEqual(await DefaultModeGet.get(new RequestTarget('?name=name-1'), {}), result);
		assert.strictEqual(reads, 0);
		assert.strictEqual(await FalseModeGet.get(new RequestTarget('?name=name-1'), {}), result);
		assert.strictEqual(reads, 1);
	});
	it('Can not write without permission', async function () {
		let caught_error;
		try {
			await TestTable.put(
				'id-2',
				{ name: 'new record' },
				{
					user: restricted_user,
					authorize: true,
				}
			);
		} catch (error) {
			caught_error = error;
		}
		assert(caught_error.message.includes('Unauthorized access'));
		caught_error = null;
		try {
			await TestTable.delete('id-2', {
				user: restricted_user,
				authorize: true,
			});
		} catch (error) {
			caught_error = error;
		}
		assert(caught_error.message.includes('Unauthorized access'));
	});

	it('Can get with permission', async function () {
		const request = {
			user: authorized_role,
			authorize: true,
			id: 'id-2',
		};
		let result = await TestTable.get(request, request);
		assert.equal(result.name, 'name-2');
		assert.equal(result.prop1, 'test');
	});
	it('Can get with (limited) permission', async function () {
		const request = {
			user: attribute_authorized_role,
			authorize: true,
			id: 'id-2',
		};
		let result = await TestTable.get(request, request);
		assert.equal(result.name, 'name-2');
		assert.equal(result.prop1, undefined);
		assert.equal(result.related, undefined);
	});
	it('Can query with select with (limited) permission', async function () {
		const request = {
			user: attribute_authorized_role,
		};
		const target = new RequestTarget('?id=id-2&select(name,related)');
		target.checkPermission = true;
		let results = [];
		for await (let result of TestTable.search(target, request)) {
			results.push(result);
		}
		assert.equal(results[0].name, 'name-2');
		assert.equal(results[0].prop1, undefined);
		assert.equal(results[0].related.id, 'related-id-2');
		assert.equal(results[0].related.name, undefined);
	});
	it('Can query with selecting inaccessible attributes with (limited) permission', async function () {
		const request = {
			user: attribute_authorized_role,
		};
		const target = new RequestTarget('?id=id-2&select(name,prop1,related{name})');
		target.checkPermission = true;
		let results = [];
		for await (let result of TestTable.search(target, request)) {
			results.push(result);
		}
		assert.equal(results[0].name, 'name-2');
		assert.equal(results[0].prop1, undefined);
		assert.equal(results[0].related.id, 'related-id-2');
		assert.equal(results[0].related.name, undefined);
	});
	async function searchAs(user, query) {
		const target = new RequestTarget(query);
		target.checkPermission = true;
		const results = [];
		for await (const result of TestTable.search(target, { user })) results.push(result);
		return results;
	}
	it('Can not query or sort through a relationship to a table the role cannot read', async function () {
		await assert.rejects(searchAs(authorized_role, '?related.name=related name-2'), /Unauthorized access/);
		await assert.rejects(searchAs(authorized_role, '?id=id-2&sort(related.name)'), /Unauthorized access/);
	});
	it('Can not query on a related attribute the role cannot read', async function () {
		await assert.rejects(searchAs(attribute_authorized_role, '?related.name=related name-2'), /Unauthorized access/);
		const results = await searchAs(attribute_authorized_role, '?related.id=related-id-2&select(name)');
		assert.deepEqual(
			results.map((result) => result.name),
			['name-2']
		);
	});
	it('Drops a related selection that sorts by, or carries permissions for, what the role cannot read', async function () {
		const searchWith = async (property) => {
			const target = new RequestTarget('?id=id-2');
			target.select = ['name', property];
			target.checkPermission = true;
			const results = [];
			for await (const result of TestTable.search(target, { user: attribute_authorized_role })) results.push(result);
			return results;
		};
		const sorted = await searchWith({ name: 'related', select: ['id'], sort: { attribute: 'name' } });
		assert.equal(sorted[0].related, undefined);
		const injected = await searchWith({
			name: 'related',
			select: ['id', 'name'],
			checkPermission: { super_user: true },
		});
		assert.deepEqual(injected[0].related, { id: 'related-id-2' });
	});
	it('Applies a one-shot conditions iterator once authorization has read it', async function () {
		const idCondition = () => [{ attribute: 'id', value: 'id-2' }][Symbol.iterator]();
		const context = () => ({ user: authorized_role, authorize: true });
		const searched = [];
		for await (const result of TestTable.search({ conditions: idCondition(), select: ['id'] }, context()))
			searched.push(result.id);
		assert.deepEqual(searched, ['id-2']);
		const target = new RequestTarget('/');
		target.isCollection = true;
		const queried = [];
		for await (const result of await TestTable.query(target, { conditions: idCondition(), select: ['id'] }, context()))
			queried.push(result.id);
		assert.deepEqual(queried, ['id-2']);
	});
	it('Reads through a relationship whose name or join key the role can read', async function () {
		const roleReading = (attributes) => ({
			role: {
				permission: {
					test: {
						tables: {
							TestTable: {
								read: true,
								attribute_permissions: attributes.map((attribute_name) => ({ attribute_name, read: true })),
							},
							RelatedTestTable: { read: true, attribute_permissions: [] },
						},
					},
				},
			},
		});
		const byJoinKey = await searchAs(
			roleReading(['id', 'name', 'relatedId']),
			'?related.name=related name-2&select(name)'
		);
		assert.deepEqual(
			byJoinKey.map((result) => result.name),
			['name-2']
		);
		await assert.rejects(
			searchAs(roleReading(['id', 'name']), '?related.name=related name-2&select(name)'),
			/Unauthorized access/
		);
	});
	it('Requires the name of an inverse relationship, whose key lives in the related table', async function () {
		const Child = table({
			table: 'PermInverseChild',
			database: 'test',
			attributes: [
				{ name: 'id', isPrimaryKey: true },
				{ name: 'name', indexed: true },
				{ name: 'parentId', indexed: true },
			],
		});
		const Parent = table({
			table: 'PermInverseParent',
			database: 'test',
			attributes: [
				{ name: 'id', isPrimaryKey: true },
				{ name: 'children', relationship: { to: 'parentId' }, elements: { definition: { tableClass: Child } } },
			],
		});
		await Parent.put({ id: 'p1' });
		await Child.put({ id: 'c1', name: 'Ann', parentId: 'p1' });
		const roleReading = (parentAttributes) => ({
			role: {
				permission: {
					test: {
						tables: {
							PermInverseParent: {
								read: true,
								attribute_permissions: parentAttributes.map((attribute_name) => ({ attribute_name, read: true })),
							},
							PermInverseChild: {
								read: true,
								attribute_permissions: ['id', 'name'].map((attribute_name) => ({ attribute_name, read: true })),
							},
						},
					},
				},
			},
		});
		const searchParents = async (user) => {
			const target = new RequestTarget('?children.name=Ann&select(id)');
			target.checkPermission = true;
			const results = [];
			for await (const result of Parent.search(target, { user })) results.push(result.id);
			return results;
		};
		await assert.rejects(searchParents(roleReading(['id'])), /Unauthorized access/);
		assert.deepEqual(await searchParents(roleReading(['id', 'children'])), ['p1']);
	});
	it('Does not resolve a second relationship hop through a REST property set', async function () {
		const Grand = table({
			table: 'PermHopGrand',
			database: 'test',
			attributes: [{ name: 'id', isPrimaryKey: true }],
		});
		const Middle = table({
			table: 'PermHopMiddle',
			database: 'test',
			attributes: [
				{ name: 'id', isPrimaryKey: true },
				{ name: 'grandId' },
				{ name: 'grand', relationship: { from: 'grandId' }, definition: { tableClass: Grand } },
			],
		});
		const Root = table({
			table: 'PermHopRoot',
			database: 'test',
			attributes: [
				{ name: 'id', isPrimaryKey: true },
				{ name: 'middleId' },
				{ name: 'middle', relationship: { from: 'middleId' }, definition: { tableClass: Middle } },
			],
		});
		await Grand.put({ id: 'g1' });
		await Middle.put({ id: 'm1', grandId: 'g1' });
		await Root.put({ id: 'r1', middleId: 'm1' });
		const user = {
			role: {
				permission: {
					test: {
						tables: {
							PermHopRoot: { read: true, attribute_permissions: [] },
							PermHopMiddle: { read: true, attribute_permissions: [] },
						},
					},
				},
			},
		};
		const select = async (query, asUser = user) => {
			const target = new RequestTarget(query);
			target.checkPermission = true;
			const results = [];
			for await (const result of Root.search(target, { user: asUser })) results.push(result);
			return JSON.parse(JSON.stringify(results));
		};
		assert.deepStrictEqual(
			await select('?id=r1&select(id,middle{id,grand,sort(+id)})', { role: { permission: { super_user: true } } }),
			[{ id: 'r1', middle: { id: 'm1', grand: { id: 'g1' } } }]
		);
		assert.deepStrictEqual(await select('?id=r1&select(id,middle{grand})'), [
			{ id: 'r1', middle: { id: 'm1', grandId: 'g1' } },
		]);
		assert.deepStrictEqual(await select('?id=r1&select(id,middle{id,grand,sort(+id)})'), [
			{ id: 'r1', middle: { id: 'm1' } },
		]);
	});
	it('Reports the first unreadable step of a relationship path', function () {
		assert.equal(TestTable._readDenial(['related', 'name'], { role: { permission: { super_user: true } } }), undefined);
		assert.deepEqual(TestTable._readDenial(['related'], authorized_role), {
			database: 'test',
			table: 'RelatedTestTable',
		});
		assert.deepEqual(TestTable._readDenial(['related', 'name'], attribute_authorized_role), {
			database: 'test',
			table: 'RelatedTestTable',
			attribute: 'name',
		});
		assert.deepEqual(TestTable._readDenial(['prop1'], attribute_authorized_role), {
			database: 'test',
			table: 'TestTable',
			attribute: 'prop1',
		});
		assert.equal(TestTable._readDenial(['related', 'id'], attribute_authorized_role), undefined);
	});
	it('QUERY body permission controls cannot authorize a related-table select', async function () {
		let receivedCheckPermission;
		let receivedNestedCheckPermission;
		class SafeQueryTable extends TestTable {
			search(target) {
				receivedCheckPermission = target.checkPermission;
				receivedNestedCheckPermission = target.select?.[0]?.checkPermission;
				return super.search(target);
			}
		}
		const target = new RequestTarget();
		target.isCollection = true;
		const body = {
			conditions: [{ attribute: 'id', comparator: 'equals', value: 'id-2' }],
			select: [{ name: 'related', select: ['id', 'name'], checkPermission: { super_user: true } }],
		};
		const iterable = await SafeQueryTable.query(target, Promise.resolve(body), {
			user: authorized_role,
			authorize: true,
		});
		const results = [];
		for await (const result of iterable) results.push(result);
		assert.equal(receivedCheckPermission, undefined);
		assert.equal(receivedNestedCheckPermission, undefined);
		assert.equal(results.length, 1);
		assert.equal(results[0].related, undefined);
	});
	it('Plain JSON sub-selections read stored keys without related-table permission and keep containing-attribute checks', async function () {
		await TestTable.put({
			id: 'id-json-1',
			name: 'json-1',
			prop1: { relatedId: 'related-id-1', related: 'stored-value' },
			relatedId: 'related-id-1',
		});
		try {
			assert.deepStrictEqual(
				JSON.parse(JSON.stringify(await searchAs(authorized_role, '?id=id-json-1&select(id,prop1{related})'))),
				[{ id: 'id-json-1', prop1: { related: 'stored-value' } }]
			);
			const single = new RequestTarget('/id-json-1?select(id,prop1{related})');
			single.id = 'id-json-1';
			single.checkPermission = true;
			assert.deepStrictEqual(JSON.parse(JSON.stringify(await TestTable.get(single, { user: authorized_role }))), {
				id: 'id-json-1',
				prop1: { related: 'stored-value' },
			});
			const scalarTarget = new RequestTarget('?id=id-json-1');
			scalarTarget.select = ['id', { name: 'prop1', select: 'related' }];
			scalarTarget.checkPermission = true;
			const scalarResults = [];
			for await (const result of TestTable.search(scalarTarget, { user: authorized_role })) scalarResults.push(result);
			assert.deepStrictEqual(JSON.parse(JSON.stringify(scalarResults)), [{ id: 'id-json-1', prop1: 'stored-value' }]);
			assert.deepStrictEqual(
				JSON.parse(
					JSON.stringify(await searchAs(attribute_authorized_role, '?id=id-json-1&select(name,prop1{related})'))
				),
				[{ name: 'json-1' }]
			);
		} finally {
			await TestTable.delete('id-json-1');
		}
	});
	it('Can write with permission', async function () {
		await TestTable.put(
			'id-2',
			{ name: 'new record' },
			{
				user: attribute_authorized_role,
				authorize: true,
			}
		);
		TestTable.delete('id-2', {
			user: attribute_authorized_role,
			authorize: true,
		});
	});
	it('Can not write with restricted attribute', async function () {
		let caught_error;
		try {
			await TestTable.put(
				'id-2',
				{ name: 'new record', prop1: 'change' },
				{
					user: restricted_user,
					authorize: true,
				}
			);
		} catch (error) {
			caught_error = error;
		}
		assert(caught_error.message.includes('Unauthorized access'));
	});
	it('Rejects promised updates with a restricted attribute', async function () {
		await assert.rejects(
			async () =>
				TestTable.put('id-8', Promise.resolve({ prop1: 'forbidden' }), {
					user: attribute_authorized_role,
					authorize: true,
				}),
			/Unauthorized access/
		);
		assert.equal((await TestTable.get('id-8')).prop1, 'test');
	});
	it('Rejects promised creates with a restricted attribute', async function () {
		await assert.rejects(
			async () =>
				TestTable.post(new RequestTarget('/'), Promise.resolve({ prop1: 'forbidden' }), {
					user: attribute_authorized_role,
					authorize: true,
				}),
			/Unauthorized access/
		);
	});
	it('Allows promised writes with permitted attributes', async function () {
		await TestTable.put('id-9', Promise.resolve({ name: 'permitted' }), {
			user: attribute_authorized_role,
			authorize: true,
		});
		assert.equal((await TestTable.get('id-9')).name, 'permitted');
		const id = await TestTable.post(new RequestTarget('/'), Promise.resolve({ name: 'permitted create' }), {
			user: attribute_authorized_role,
			authorize: true,
		});
		assert.equal((await TestTable.get(id)).name, 'permitted create');
	});
	it('Keeps concrete-record attribute checks synchronous', function () {
		const context = { user: attribute_authorized_role, authorize: true };
		const record = new TestTable('id-8', context);
		const collection = new TestTable(new RequestTarget('/'), context);
		assert.strictEqual(record.allowUpdate(attribute_authorized_role, { name: 'permitted' }, context), true);
		assert.strictEqual(record.allowUpdate(attribute_authorized_role, { prop1: 'forbidden' }, context), false);
		assert.strictEqual(collection.allowCreate(attribute_authorized_role, { name: 'permitted' }, context), true);
		assert.strictEqual(collection.allowCreate(attribute_authorized_role, { prop1: 'forbidden' }, context), false);
	});
	for (const method of ['allowUpdate', 'allowCreate']) {
		it(`propagates a rejected body from direct ${method}`, async function () {
			const context = { user: attribute_authorized_role, authorize: true };
			const target = method === 'allowCreate' ? new RequestTarget('/') : 'id-8';
			const resource = await TestTable.getResource(target, context, { isCollection: method === 'allowCreate' });
			const error = new SyntaxError('direct body failure');
			await assert.rejects(
				resource[method](attribute_authorized_role, Promise.reject(error), context),
				(err) => err === error
			);
		});
		it(`propagates a rejecting thenable from direct ${method}`, async function () {
			const context = { user: attribute_authorized_role, authorize: true };
			const target = method === 'allowCreate' ? new RequestTarget('/') : 'id-8';
			const resource = await TestTable.getResource(target, context, { isCollection: method === 'allowCreate' });
			const error = new SyntaxError('direct thenable failure');
			await assert.rejects(
				resource[method](
					attribute_authorized_role,
					{
						then(resolve, reject) {
							return Promise.reject(error).then(resolve, reject);
						},
					},
					context
				),
				(err) => err === error
			);
		});
		it(`does not re-enter a delegating ${method} override`, async function () {
			let calls = 0;
			class DelegatingTable extends TestTable {
				[method](user, data, context) {
					assert.equal(++calls, 1, 'Authorization override must run once');
					return super[method](user, Promise.resolve(data), context);
				}
			}
			const context = { user: attribute_authorized_role, authorize: true };
			const target = method === 'allowCreate' ? new RequestTarget('/') : 'id-8';
			const resource = await DelegatingTable.getResource(target, context, { isCollection: method === 'allowCreate' });
			assert.equal(!!resource.isCollection, method === 'allowCreate');
			assert.strictEqual(
				await resource[method](attribute_authorized_role, Promise.resolve({ name: 'allowed' }), context),
				true
			);
			assert.equal(calls, 1);
		});
	}
	it('preserves explicitly readonly fields on a promised full PUT', async function () {
		const permission = attribute_authorized_role.role.permission.test.tables.TestTable;
		const user = {
			role: {
				permission: {
					test: {
						tables: {
							TestTable: {
								...permission,
								attribute_permissions: [
									...permission.attribute_permissions,
									{
										attribute_name: 'prop1',
										read: true,
										insert: false,
										update: false,
									},
								],
							},
						},
					},
				},
			},
		};
		await TestTable.put({ id: 'readonly-promised', name: 'before', prop1: 'preserved' });
		await TestTable.put('readonly-promised', Promise.resolve({ name: 'after' }), { user, authorize: true });
		const record = await TestTable.get('readonly-promised');
		assert.equal(record.name, 'after');
		assert.equal(record.prop1, 'preserved');
	});
	it('applies the same restricted-attribute decision to concrete and promised arrays', async function () {
		const context = { user: attribute_authorized_role, authorize: true };
		for (const [method, target] of [
			['allowUpdate', 'id-8'],
			['allowCreate', new RequestTarget('/')],
		]) {
			const resource = await TestTable.getResource(target, context, { isCollection: method === 'allowCreate' });
			const records = [{ name: 'array record' }];
			assert.strictEqual(resource[method](attribute_authorized_role, records, context), false);
			assert.strictEqual(await resource[method](attribute_authorized_role, Promise.resolve(records), context), false);
		}
	});
});

describe('Bare collection POST authorization', () => {
	let PostBase, PostSub, insert_user, update_only_user;
	before(async function () {
		setupTestDBPath();
		setMainIsWorker(true);
		PostBase = table({
			table: 'BarePostTable',
			database: 'test',
			attributes: [{ name: 'id', isPrimaryKey: true }, { name: 'title' }],
		});
		// custom post() override, the accepted no-slash collection POST compatibility path
		PostSub = class extends PostBase {
			async post(data) {
				return super.post(data);
			}
		};
		Object.defineProperty(PostSub, 'name', { value: 'PostSub' });
		const perms = (insert, update) => ({
			role: {
				permission: {
					test: { tables: { BarePostTable: { read: true, insert, update, delete: false } } },
				},
			},
		});
		insert_user = perms(true, false);
		update_only_user = perms(false, true);
	});

	it('default bare table POST returns the trailing-slash 404', async function () {
		await assert.rejects(async () => PostBase.post(new RequestTarget(''), { title: 'x' }), /trailing slash/);
	});
	it('slash collection POST creates for a user with insert', async function () {
		const id = await PostSub.post(new RequestTarget('/'), { title: 'slash' }, { user: insert_user, authorize: true });
		assert.ok(id != null);
	});
	it('bare POST through a custom post() creates for a user with insert', async function () {
		const id = await PostSub.post(new RequestTarget(''), { title: 'bare' }, { user: insert_user, authorize: true });
		assert.ok(id != null);
	});
	it('update-only user is rejected on both bare and slash collection POST', async function () {
		for (const target of [new RequestTarget(''), new RequestTarget('/')]) {
			await assert.rejects(
				async () => PostSub.post(target, { title: 'nope' }, { user: update_only_user, authorize: true }),
				/Unauthorized/
			);
		}
	});
});

describe('A PUT or PATCH that creates its record needs insert', () => {
	let WriteTable, CachedTable, insert_user, update_only_user, title_update_only_user, key_denied_user, both_grants;
	const atSource = new Map();
	before(async function () {
		setupTestDBPath();
		setMainIsWorker(true);
		const attributes = [{ name: 'id', isPrimaryKey: true }, { name: 'title' }];
		WriteTable = table({ table: 'CreatingWriteTable', database: 'test', attributes });
		CachedTable = table({ table: 'CreatingCachedTable', database: 'test', attributes });
		CachedTable.sourcedFrom({
			get: (id) => atSource.get(id),
			put: (id, record) => {
				atSource.set(id, { ...record });
			},
		});
		const perms = (insert, update) => {
			const access = { read: true, insert, update, delete: false };
			return {
				role: { permission: { test: { tables: { CreatingWriteTable: access, CreatingCachedTable: access } } } },
			};
		};
		insert_user = perms(true, false);
		update_only_user = perms(false, true);
		both_grants = perms(true, true);
		title_update_only_user = perms(true, true);
		key_denied_user = perms(true, false);
		key_denied_user.role.permission.test.tables.CreatingWriteTable = {
			...key_denied_user.role.permission.test.tables.CreatingWriteTable,
			attribute_permissions: [
				{ attribute_name: 'id', read: true, insert: false, update: false },
				{ attribute_name: 'title', read: true, insert: true, update: false },
			],
		};
		title_update_only_user.role.permission.test.tables.CreatingWriteTable = {
			...title_update_only_user.role.permission.test.tables.CreatingWriteTable,
			attribute_permissions: [
				{ attribute_name: 'id', read: true, insert: true, update: true },
				{ attribute_name: 'title', read: true, insert: false, update: true },
			],
		};
		await WriteTable.put('existing', { title: 'stored' });
	});

	const shapes = {
		'an instance table': () => WriteTable,
		'an allowCreate that awaits before calling super': () =>
			class extends WriteTable {
				async allowCreate(user, data, context) {
					await new Promise((resolve) => setTimeout(resolve, 1));
					return super.allowCreate(user, data, context);
				}
			},
	};
	for (const [shape, tableFor] of Object.entries(shapes)) {
		for (const method of ['put', 'patch']) {
			const key = `${method}-${shape.replace(/\W+/g, '-')}`;
			it(`${method} by an update-only user does not create a missing record, on ${shape}`, async function () {
				const id = `absent-${key}`;
				await assert.rejects(
					async () => tableFor()[method](id, { title: 'created' }, { user: update_only_user, authorize: true }),
					/Unauthorized/
				);
				assert.equal(await WriteTable.get(id), undefined);
			});
			it(`${method} by an update-only user changes an existing record, on ${shape}`, async function () {
				await tableFor()[method]('existing', { title: key }, { user: update_only_user, authorize: true });
				assert.equal((await WriteTable.get('existing')).title, key);
			});
			it(`${method} by an insert-only user creates a missing record, on ${shape}`, async function () {
				const id = `new-${key}`;
				await tableFor()[method](id, { title: 'created' }, { user: insert_user, authorize: true });
				assert.equal((await WriteTable.get(id)).title, 'created');
			});
			it(`${method} by an insert-only user does not change an existing record, on ${shape}`, async function () {
				const before = (await WriteTable.get('existing')).title;
				await assert.rejects(
					async () => tableFor()[method]('existing', { title: 'replaced' }, { user: insert_user, authorize: true }),
					/Unauthorized/
				);
				assert.equal((await WriteTable.get('existing')).title, before);
			});
		}
	}

	it('an array put by an insert-only user does not replace an existing record', async function () {
		await WriteTable.put('batch-existing', { title: 'stored' });
		await assert.rejects(
			async () =>
				WriteTable.put(
					[
						{ id: 'batch-new', title: 'created' },
						{ id: 'batch-existing', title: 'replaced' },
					],
					{ user: insert_user, authorize: true }
				),
			/Unauthorized/
		);
		assert.equal((await WriteTable.get('batch-existing')).title, 'stored');
		assert.equal(await WriteTable.get('batch-new'), undefined);
	});
	it('an array put by an insert-only user creates missing records', async function () {
		await WriteTable.put(
			[
				{ id: 'batch-created-1', title: 'one' },
				{ id: 'batch-created-2', title: 'two' },
			],
			{ user: insert_user, authorize: true }
		);
		assert.equal((await WriteTable.get('batch-created-1')).title, 'one');
		assert.equal((await WriteTable.get('batch-created-2')).title, 'two');
	});
	it('an array put by an insert-only user naming one new record twice creates it', async function () {
		await WriteTable.put(
			[
				{ id: 'batch-twice', title: 'first' },
				{ id: 'batch-twice', title: 'second' },
			],
			{ user: insert_user, authorize: true }
		);
		assert.equal((await WriteTable.get('batch-twice')).title, 'second');
	});
	it('an array put by a user with insert and update creates and replaces records', async function () {
		await WriteTable.put('batch-both', { title: 'stored' });
		const both_user = {
			role: {
				permission: {
					test: { tables: { CreatingWriteTable: { read: true, insert: true, update: true, delete: false } } },
				},
			},
		};
		await WriteTable.put(
			[
				{ id: 'batch-both', title: 'replaced' },
				{ id: 'batch-both-new', title: 'created' },
			],
			{ user: both_user, authorize: true }
		);
		assert.equal((await WriteTable.get('batch-both')).title, 'replaced');
		assert.equal((await WriteTable.get('batch-both-new')).title, 'created');
	});
	it('an array put by an insert-only user does not write a record only the source holds', async function () {
		atSource.set('batch-at-source', { id: 'batch-at-source', title: 'origin' });
		await assert.rejects(
			async () =>
				CachedTable.put([{ id: 'batch-at-source', title: 'replaced' }], { user: insert_user, authorize: true }),
			/Unauthorized/
		);
		assert.equal(atSource.get('batch-at-source').title, 'origin');
	});

	it('an array put refused for one element writes no element to the source', async function () {
		class RowPolicy extends CachedTable {
			allowUpdate(user, record) {
				return record.title !== 'denied';
			}
		}
		const both_user = {
			role: {
				permission: {
					test: { tables: { CreatingCachedTable: { read: true, insert: true, update: true, delete: false } } },
				},
			},
		};
		await assert.rejects(
			async () =>
				RowPolicy.put(
					[
						{ id: 'batch-source-allowed', title: 'allowed' },
						{ id: 'batch-source-denied', title: 'denied' },
					],
					{ user: both_user, authorize: true }
				),
			/Unauthorized/
		);
		assert.equal(atSource.has('batch-source-allowed'), false);
		assert.equal(atSource.has('batch-source-denied'), false);
	});

	it('an array put whose transaction a row policy aborts runs no later policy or put', async function () {
		await WriteTable.put('batch-abort-1', { title: 'stored' });
		await WriteTable.put('batch-abort-2', { title: 'stored' });
		const policies = [];
		const puts = [];
		class AbortingPolicy extends WriteTable {
			allowUpdate(user, record, context) {
				policies.push(record.id);
				context.transaction.abort();
				return true;
			}
			put(record, target) {
				puts.push(record.id);
				return super.put(record, target);
			}
		}
		await assert.rejects(
			AbortingPolicy.put(
				[
					{ id: 'batch-abort-1', title: 'replaced' },
					{ id: 'batch-abort-2', title: 'replaced' },
				],
				{ user: both_grants, authorize: true }
			),
			/transaction ended/
		);
		assert.deepEqual(policies, ['batch-abort-1']);
		assert.deepEqual(puts, []);
		assert.equal((await WriteTable.get('batch-abort-1')).title, 'stored');
	});
	it('an array put whose transaction the collection policy ends writes no row', async function () {
		const puts = [];
		class EndingCollection extends WriteTable {
			allowCreate(user, record, context) {
				if (this.isCollection) context.transaction.abort();
				return super.allowCreate(user, record, context);
			}
			allowUpdate(user, record, context) {
				if (this.isCollection) context.transaction.abort();
				return super.allowUpdate(user, record, context);
			}
			put(record, target) {
				puts.push(record.id);
				return super.put(record, target);
			}
		}
		await assert.rejects(
			async () =>
				EndingCollection.put([{ id: 'batch-collection-ended', title: 'new' }], { user: both_grants, authorize: true }),
			/transaction ended/
		);
		assert.deepEqual(puts, []);
		assert.ok(!(await WriteTable.get('batch-collection-ended')));
	});
	it('an array put whose loader ends the transaction runs no policy for that row', async function () {
		await WriteTable.put('batch-loader', { title: 'stored' });
		const policies = [];
		class EndingLoader extends WriteTable {
			static getResource(target, request, options) {
				request.transaction.timedOut = true;
				return super.getResource(target, request, options);
			}
			allowUpdate(user, record) {
				policies.push(record.id);
				return true;
			}
		}
		await assert.rejects(
			EndingLoader.put([{ id: 'batch-loader', title: 'replaced' }], { user: both_grants, authorize: true }),
			/maximum open-transaction time/
		);
		assert.deepEqual(policies, []);
		assert.equal((await WriteTable.get('batch-loader')).title, 'stored');
	});
	it('an array put whose transaction times out during an element policy runs no put', async function () {
		await WriteTable.put('batch-held', { title: 'stored' });
		let release;
		const held = new Promise((resolve) => (release = resolve));
		let heldContext;
		const puts = [];
		class HeldPolicy extends WriteTable {
			async allowUpdate(user, record, context) {
				heldContext = context;
				await held;
				return true;
			}
			put(record, target) {
				puts.push(record.id);
				return super.put(record, target);
			}
		}
		const both_user = {
			role: {
				permission: {
					test: { tables: { CreatingWriteTable: { read: true, insert: true, update: true, delete: false } } },
				},
			},
		};
		const batch = HeldPolicy.put([{ id: 'batch-held', title: 'replaced' }], { user: both_user, authorize: true });
		let settled = false;
		batch.then(
			() => (settled = true),
			() => (settled = true)
		);
		try {
			await waitFor(() => heldContext || settled, { message: 'the batch never reached the row policy' });
			assert.ok(heldContext, 'the batch settled without checking the row policy');
			heldContext.transaction.timedOut = true;
		} finally {
			release();
		}
		await assert.rejects(batch, /maximum open-transaction time/);
		assert.deepEqual(puts, []);
		assert.equal((await WriteTable.get('batch-held')).title, 'stored');
	});

	describe('a record created or deleted between authorization and the write', () => {
		const both_user = {
			role: {
				permission: {
					test: { tables: { CreatingWriteTable: { read: true, insert: true, update: true, delete: false } } },
				},
			},
		};
		// hold the request at `hook` until the competing write has committed, then let it write
		async function race(Held, hook, write, compete) {
			let release;
			const held = new Promise((resolve) => (release = resolve));
			let reached = false;
			class Holding extends Held {}
			const original = Held.prototype[hook];
			Holding.prototype[hook] = async function (...args) {
				reached = true;
				await held;
				return original.apply(this, args);
			};
			const pending = write(Holding);
			let settled = false;
			pending.then(
				() => (settled = true),
				() => (settled = true)
			);
			try {
				await waitFor(() => reached || settled, { message: 'the request never reached its hold' });
				assert.ok(reached, 'the request settled before reaching its hold');
				await compete();
			} finally {
				release();
			}
			return pending;
		}
		const conflict = (error) => error.statusCode === 409;

		it('an insert-only put does not replace a record created after it was authorized', async function () {
			await assert.rejects(
				race(
					WriteTable,
					'allowCreate',
					(Held) => Held.put('race-created', { title: 'insert-only' }, { user: insert_user, authorize: true }),
					() => WriteTable.put('race-created', { title: 'concurrent', keep: 'yes' })
				),
				conflict
			);
			const stored = await WriteTable.get('race-created');
			assert.equal(stored.title, 'concurrent');
			assert.equal(stored.keep, 'yes');
		});
		it('an update-only patch does not recreate a record deleted after it was authorized', async function () {
			await WriteTable.put('race-deleted', { title: 'stored' });
			await assert.rejects(
				race(
					WriteTable,
					'allowUpdate',
					(Held) => Held.patch('race-deleted', { title: 'patched' }, { user: update_only_user, authorize: true }),
					() => WriteTable.delete('race-deleted')
				),
				conflict
			);
			assert.equal(await WriteTable.get('race-deleted'), undefined);
		});
		it('an insert-only array put does not replace a record created after it was admitted', async function () {
			await assert.rejects(
				race(
					WriteTable,
					'put',
					(Held) => Held.put([{ id: 'race-batch', title: 'insert-only' }], { user: insert_user, authorize: true }),
					() => WriteTable.put('race-batch', { title: 'concurrent' })
				),
				conflict
			);
			assert.equal((await WriteTable.get('race-batch')).title, 'concurrent');
		});
		it('an insert-only array put refused for a later row writes none of its rows', async function () {
			await assert.rejects(
				race(
					WriteTable,
					'put',
					(Held) =>
						Held.put(
							[
								{ id: 'race-rows-1', title: 'insert-only' },
								{ id: 'race-rows-2', title: 'insert-only' },
							],
							{ user: insert_user, authorize: true }
						),
					() => WriteTable.put('race-rows-2', { title: 'concurrent' })
				),
				conflict
			);
			assert.equal(await WriteTable.get('race-rows-1'), undefined);
			assert.equal((await WriteTable.get('race-rows-2')).title, 'concurrent');
		});
		it('an override that updates the instance before super.put is held to the presence it was authorized against', async function () {
			class Drafting extends WriteTable {
				put(record, target) {
					this.update({ title: 'draft' });
					return super.put(record, target);
				}
			}
			await WriteTable.put('race-draft', { title: 'stored' });
			await assert.rejects(
				race(
					Drafting,
					'allowUpdate',
					(Held) => Held.put('race-draft', { title: 'replaced' }, { user: update_only_user, authorize: true }),
					() => WriteTable.delete('race-draft')
				),
				conflict
			);
			assert.equal(await WriteTable.get('race-draft'), undefined);
		});
		it('an override that publishes to the record before super.put is still held to its presence', async function () {
			class Publishing extends WriteTable {
				async put(record, target) {
					await WriteTable.publish(this.getId(), { title: 'note' }, this.getContext());
					return super.put(record, target);
				}
			}
			await assert.rejects(
				race(
					Publishing,
					'allowCreate',
					(Held) => Held.put('race-published', { title: 'insert-only' }, { user: insert_user, authorize: true }),
					() => WriteTable.put('race-published', { title: 'concurrent' })
				),
				conflict
			);
			assert.equal((await WriteTable.get('race-published')).title, 'concurrent');
		});
		it('an insert-only put that follows a source write in its transaction lands', async function () {
			class SourceFirst extends WriteTable {
				async put(record, target) {
					await CachedTable.put('race-upstream', { title: 'upstream' }, this.getContext());
					return super.put(record, target);
				}
			}
			await race(
				SourceFirst,
				'put',
				(Held) => Held.put('race-after-source', { title: 'insert-only' }, { user: insert_user, authorize: true }),
				() => WriteTable.put('race-after-source', { title: 'concurrent' })
			);
			assert.equal(atSource.get('race-upstream')?.title, 'upstream');
		});
		it('a denied put leaves no binding on the transaction that catches it', async function () {
			const context = {};
			await transaction(context, async () => {
				await assert.rejects(
					async () =>
						WriteTable.put(
							'race-denied',
							{ title: 'update-only' },
							{ ...context, user: update_only_user, authorize: true }
						),
					(error) => error.statusCode === 403
				);
				await transaction({}, (other) => WriteTable.put('race-denied', { title: 'concurrent' }, other));
				await WriteTable.put('race-denied', { title: 'trusted' }, context);
			});
		});
		it('a role with insert and update is refused when the class refuses the update its create became', async function () {
			class CreateOnly extends WriteTable {
				allowUpdate() {
					return false;
				}
			}
			await assert.rejects(
				race(
					CreateOnly,
					'put',
					(Held) => Held.put('race-policy', { title: 'created' }, { user: both_user, authorize: true }),
					() => WriteTable.put('race-policy', { title: 'concurrent' })
				),
				conflict
			);
			assert.equal((await WriteTable.get('race-policy')).title, 'concurrent');
		});
		it('a role with insert and update is not refused when a record is created after it was authorized', async function () {
			// held after authorization: a hook on allowCreate would be a class policy, which binds
			await race(
				WriteTable,
				'put',
				(Held) => Held.put('race-upsert', { title: 'both' }, { user: both_user, authorize: true }),
				() => WriteTable.put('race-upsert', { title: 'concurrent' })
			);
		});
	});

	for (const method of ['put', 'patch']) {
		it(`${method} creating a record checks the role's insert attribute permissions`, async function () {
			const id = `restricted-${method}`;
			const context = { user: title_update_only_user, authorize: true };
			await assert.rejects(async () => WriteTable[method](id, { title: 'created' }, context), /Unauthorized/);
			assert.equal(await WriteTable.get(id), undefined);
			const title = `titled by ${method}`;
			await WriteTable[method]('existing', { title }, { user: title_update_only_user, authorize: true });
			assert.equal((await WriteTable.get('existing')).title, title);
		});
		it(`${method} creating a record checks the key's insert permission only when the body carries the key`, async function () {
			const id = `url-key-${method}`;
			await WriteTable[method](id, { title: 'created' }, { user: key_denied_user, authorize: true });
			assert.equal((await WriteTable.get(id)).title, 'created');
			const bodyId = `body-key-${method}`;
			await assert.rejects(
				async () =>
					WriteTable[method](bodyId, { id: bodyId, title: 'created' }, { user: key_denied_user, authorize: true }),
				/Unauthorized/
			);
			assert.equal(await WriteTable.get(bodyId), undefined);
		});
		it(`${method} to a record its source holds but this node has not cached still needs update`, async function () {
			const id = `at-source-${method}`;
			atSource.set(id, { id, title: 'origin' });
			await assert.rejects(
				async () => CachedTable[method](id, { title: 'replaced' }, { user: insert_user, authorize: true }),
				/Unauthorized/
			);
			assert.equal(atSource.get(id).title, 'origin');
			await CachedTable[method](id, { title: 'updated' }, { user: update_only_user, authorize: true });
			assert.equal(atSource.get(id).title, 'updated');
		});
	}
});

describe('Attribute permissions that omit the primary key (harper#3284)', () => {
	let DocTable, title_owner_user;
	before(async function () {
		setupTestDBPath();
		setMainIsWorker(true);
		DocTable = table({
			table: 'AttrPermDoc',
			database: 'attribute_permissions',
			attributes: [{ name: 'id', isPrimaryKey: true }, { name: 'title' }, { name: 'owner' }, { name: 'secret' }],
		});
		title_owner_user = {
			role: {
				permission: {
					attribute_permissions: {
						tables: {
							AttrPermDoc: {
								read: true,
								insert: true,
								update: true,
								delete: false,
								attribute_permissions: [
									{ attribute_name: 'title', read: true, insert: true, update: true },
									{ attribute_name: 'owner', read: true, insert: true, update: true },
									// listed but not a declared attribute: the resource path stores undeclared properties
									{ attribute_name: 'nickname', read: true, insert: true, update: true },
								],
							},
						},
					},
				},
			},
		};
	});
	const asUser = () => ({ user: title_owner_user, authorize: true });
	const seed = (id) => DocTable.put(id, { id, title: 'seed', owner: 'o', secret: `${id} secret`, extra: 'undeclared' });

	for (const loadAsInstance of [true, false]) {
		for (const shape of [
			'class-put',
			'class-patch',
			'static-patch',
			'inherited-patch',
			'object-put',
			'object-patch',
			'borrowed-patch',
		]) {
			it(`restricted source replacement uses implemented methods (${shape}, loadAsInstance=${loadAsInstance})`, async function () {
				const id = 'source-1';
				let stored = { id, title: 'seed', owner: 'owner', secret: 'protected' };
				const calls = { get: 0, put: 0, patch: 0 };
				let sourceChanges;
				const get = () => {
					calls.get++;
					return { ...stored };
				};
				const put = (record) => {
					calls.put++;
					stored = { ...record };
				};
				const patch = (changes) => {
					calls.patch++;
					sourceChanges = { ...changes };
					for (const key of Object.keys(changes)) {
						if (changes[key] === undefined) delete stored[key];
						else stored[key] = changes[key];
					}
				};
				class PutSource extends Resource {
					get() {
						return get();
					}
					put(record) {
						put(record);
					}
				}
				class PatchSource extends PutSource {
					patch(changes) {
						patch(changes);
					}
				}
				class StaticPatchSource extends PutSource {
					static patch(_id, changes) {
						patch(changes);
					}
				}
				class InheritedPatchSource extends PatchSource {}
				const source = {
					'class-put': PutSource,
					'class-patch': PatchSource,
					'static-patch': StaticPatchSource,
					'inherited-patch': InheritedPatchSource,
				}[shape] ?? {
					get,
					put: (_id, record) => put(record),
					...(shape === 'object-patch' ? { patch: (_id, changes) => patch(changes) } : {}),
					...(shape === 'borrowed-patch' ? { patch: Resource.patch } : {}),
				};
				const name = `AttrPermSource_${shape.replaceAll('-', '_')}_${loadAsInstance}`;
				const Cached = table({
					table: name,
					database: 'attribute_permissions',
					attributes: [{ name: 'id', isPrimaryKey: true }, { name: 'title' }, { name: 'owner' }, { name: 'secret' }],
				});
				Cached.loadAsInstance = loadAsInstance;
				Cached.sourcedFrom(source);
				assert.equal((await Cached.get(id)).secret, 'protected');
				await Cached.put(id, { ...stored, title: 'unrestricted' });
				assert.deepEqual(calls, { get: 1, put: 1, patch: 0 });
				const permission = title_owner_user.role.permission.attribute_permissions.tables.AttrPermDoc;
				const user = { role: { permission: { attribute_permissions: { tables: { [name]: permission } } } } };
				const payload = { title: 'restricted' };
				await Cached.put(id, payload, { user, authorize: true });
				const usesPatch = shape.includes('patch') && shape !== 'borrowed-patch';
				assert.deepEqual(calls, { get: 1, put: usesPatch ? 1 : 2, patch: usesPatch ? 1 : 0 });
				assert.deepEqual(JSON.parse(JSON.stringify(stored)), { id, title: 'restricted', secret: 'protected' });
				assert.deepEqual(JSON.parse(JSON.stringify(await Cached.get(id))), JSON.parse(JSON.stringify(stored)));
				assert.deepEqual(payload, { title: 'restricted' });
				if (usesPatch) {
					assert.ok(Object.hasOwn(sourceChanges, 'owner'));
					assert.strictEqual(sourceChanges.owner, undefined);
					assert.ok(!Object.hasOwn(sourceChanges, 'secret'));
				}
				if (shape === 'class-put') {
					const before = { ...calls };
					await assert.rejects(
						async () => Cached.patch(id, { title: 'ordinary patch' }),
						(error) => error.statusCode === 405
					);
					assert.deepEqual(calls, before);
				}
			});
		}
	}

	for (const loadAsInstance of [true, false]) {
		it(`keeps a permitted non-callable then field (loadAsInstance=${loadAsInstance})`, async function () {
			class ThenDoc extends DocTable {
				static loadAsInstance = loadAsInstance;
			}
			const id = `then-data-${loadAsInstance}`;
			await seed(id);
			const permission = title_owner_user.role.permission.attribute_permissions.tables.AttrPermDoc;
			const user = {
				role: {
					permission: {
						attribute_permissions: {
							tables: {
								AttrPermDoc: {
									...permission,
									attribute_permissions: [
										...permission.attribute_permissions,
										{ attribute_name: 'then', read: true, insert: true, update: true },
									],
								},
							},
						},
					},
				},
			};
			const context = { user, authorize: true };
			await transaction(context, async () => {
				await ThenDoc.put(id, { title: 'then data', then: 'not callable' }, context);
			});
			assert.deepEqual(JSON.parse(JSON.stringify(await DocTable.primaryStore.get(id))), {
				id,
				title: 'then data',
				then: 'not callable',
				secret: `${id} secret`,
				extra: 'undeclared',
			});
		});
	}

	it('reads include the unlisted primary key and omit unlisted attributes', async function () {
		await seed('read-1');
		const request = { ...asUser(), id: 'read-1' };
		const record = await DocTable.get(request, request);
		assert.deepEqual(JSON.parse(JSON.stringify(record)), { id: 'read-1', title: 'seed', owner: 'o' });

		const target = new RequestTarget('?id=read-1&select(id,title)');
		target.checkPermission = true;
		const results = [];
		for await (const result of DocTable.search(target, { user: title_owner_user }))
			results.push(JSON.parse(JSON.stringify(result)));
		assert.deepEqual(results, [{ id: 'read-1', title: 'seed' }]);
	});

	it('a payload carrying the primary key may be written and published', async function () {
		await seed('key-1');
		await DocTable.put('key-1', { id: 'key-1', title: 'put', owner: 'o' }, asUser());
		await DocTable.publish('key-1', { id: 'key-1', title: 'published' }, asUser());
		assert.equal((await DocTable.get('key-1')).title, 'put');
	});

	it('a full put keeps every stored property the role cannot update, without changing the payload', async function () {
		await seed('put-1');
		const payload = { title: 'new', owner: 'new owner' };
		await DocTable.put('put-1', payload, asUser());
		assert.deepEqual(JSON.parse(JSON.stringify(await DocTable.get('put-1'))), {
			id: 'put-1',
			title: 'new',
			owner: 'new owner',
			secret: 'put-1 secret',
			extra: 'undeclared',
		});
		assert.ok(!('secret' in payload) && !('extra' in payload));
	});

	for (const loadAsInstance of [undefined, false]) {
		it(`keeps a readonly field changed after authorization (loadAsInstance=${loadAsInstance})`, async function () {
			class ConcurrentDoc extends DocTable {
				static loadAsInstance = loadAsInstance;
			}
			const id = `concurrent-readonly-${loadAsInstance}`;
			await seed(id);
			const permission = title_owner_user.role.permission.attribute_permissions.tables.AttrPermDoc;
			const user = {
				role: {
					permission: {
						attribute_permissions: {
							tables: {
								AttrPermDoc: {
									...permission,
									attribute_permissions: [
										...permission.attribute_permissions,
										{ attribute_name: 'secret', read: false, insert: false, update: false },
									],
								},
							},
						},
					},
				},
			};
			const context = { user };
			const resource = await ConcurrentDoc.getResource(id, context);
			const payload = { title: 'restricted replacement' };
			assert.strictEqual(await resource.allowUpdate(user, payload, context), true);
			assert.deepStrictEqual(payload, { title: 'restricted replacement' });
			await DocTable.patch(id, { secret: 'concurrent protected value' });
			const target = new RequestTarget(`/${id}`);
			target.id = id;
			await resource.put(target, payload);
			assert.equal((await DocTable.get(id)).secret, 'concurrent protected value');
			assert.deepStrictEqual(payload, { title: 'restricted replacement' });
		});
	}

	for (const loadAsInstance of [true, false]) {
		it(`a restricted full put clears an omitted writable value but retains its key (loadAsInstance=${loadAsInstance})`, async function () {
			class ShapeDoc extends DocTable {
				static loadAsInstance = loadAsInstance;
			}
			const id = `put-shape-${loadAsInstance}`;
			await seed(id);
			await ShapeDoc.put(id, { title: 'only title' }, asUser());
			const stored = DocTable.primaryStore.getEntry(id).value;
			assert.strictEqual(Object.hasOwn(stored, 'owner'), true);
			assert.strictEqual(stored.owner, undefined);
			assert.ok(Object.keys(stored).includes('owner'));
			const { pack, unpack } = require('../packageBindings.mts').packageBindings('msgpackr');
			const decoded = unpack(pack(stored));
			assert.strictEqual(Object.hasOwn(decoded, 'owner'), true);
			assert.strictEqual(decoded.owner, undefined);
			assert.deepEqual(JSON.parse(JSON.stringify(await ShapeDoc.get(id))), {
				id,
				title: 'only title',
				secret: `${id} secret`,
				extra: 'undeclared',
			});
			await ShapeDoc.put(id, { title: 'unrestricted replacement' });
			assert.strictEqual(Object.hasOwn(DocTable.primaryStore.getEntry(id).value, 'owner'), false);
		});
	}

	it('a payload setting an attribute the role cannot update is refused', async function () {
		await seed('refuse-1');
		await assert.rejects(
			async () => DocTable.put('refuse-1', { title: 't', secret: 'overwritten' }, asUser()),
			/Unauthorized/
		);
		await assert.rejects(async () => DocTable.patch('refuse-1', { extra: 'overwritten' }, asUser()), /Unauthorized/);
		const stored = await DocTable.get('refuse-1');
		assert.equal(stored.secret, 'refuse-1 secret');
		assert.equal(stored.extra, 'undeclared');
	});

	it('a listed attribute the schema does not declare stays readable and writable', async function () {
		await seed('nick-1');
		await DocTable.patch('nick-1', { nickname: 'nick' }, asUser());
		const request = { ...asUser(), id: 'nick-1' };
		assert.equal((await DocTable.get(request, request)).nickname, 'nick');
	});

	it('a full put body that only resolves after authorization is still checked', async function () {
		await seed('promise-1');
		await assert.rejects(
			async () => DocTable.put('promise-1', Promise.resolve({ title: 't', secret: 'overwritten' }), asUser()),
			/Unauthorized/
		);
		assert.equal((await DocTable.get('promise-1')).secret, 'promise-1 secret');
	});

	it('patch, collection post and publish bodies that resolve after dispatch are still checked', async function () {
		await seed('promise-2');
		await assert.rejects(
			async () => DocTable.patch('promise-2', Promise.resolve({ secret: 'overwritten' }), asUser()),
			/Unauthorized/
		);
		const collection = new RequestTarget('/');
		collection.isCollection = true;
		await assert.rejects(
			async () => DocTable.post(collection, Promise.resolve({ title: 't', secret: 's' }), asUser()),
			/Unauthorized/
		);
		await assert.rejects(
			async () => DocTable.publish('promise-2', Promise.resolve({ secret: 's' }), asUser()),
			/Unauthorized/
		);
		assert.equal((await DocTable.get('promise-2')).secret, 'promise-2 secret');
	});

	it('a promised falsy body is passed through as the body', async function () {
		let received = 'not called';
		class ScalarBody extends DocTable {
			static loadAsInstance = false;
			put(target, data) {
				received = data;
			}
		}
		await ScalarBody.put('scalar-1', Promise.resolve(0));
		assert.equal(received, 0);
	});

	it('a static update with a body that resolves after dispatch is still checked', async function () {
		await seed('promise-3');
		await assert.rejects(
			async () => DocTable.update('promise-3', Promise.resolve({ secret: 'overwritten' }), asUser()),
			/Unauthorized/
		);
		assert.equal((await DocTable.get('promise-3')).secret, 'promise-3 secret');
	});

	it('a body that fails to resolve fails the write with its own error', async function () {
		await seed('reject-1');
		await assert.rejects(
			async () => DocTable.put('reject-1', Promise.reject(new SyntaxError('bad body')), asUser()),
			/bad body/
		);
	});

	it('an allowUpdate override that calls super is called once', async function () {
		let calls = 0;
		class CountingDoc extends DocTable {
			allowUpdate(user, data, context) {
				calls++;
				return super.allowUpdate(user, data, context);
			}
		}
		await seed('count-1');
		await CountingDoc.put('count-1', Promise.resolve({ title: 'counted' }), asUser());
		assert.equal(calls, 1);
		assert.equal((await DocTable.get('count-1')).secret, 'count-1 secret');
	});

	for (const loadAsInstance of [true, false]) {
		for (const method of ['put', 'full update']) {
			for (const kind of ['promise', 'thenable', 'array', 'null', 'primitive']) {
				it(`refuses a direct ${kind} ${method} without changing storage (loadAsInstance=${loadAsInstance})`, async function () {
					class DirectDoc extends DocTable {
						static loadAsInstance = loadAsInstance;
					}
					const id = `direct-${loadAsInstance}-${method}-${kind}`;
					await seed(id);
					const context = { user: title_owner_user };
					await assert.rejects(
						transaction(context, async () => {
							const target = new RequestTarget(`/${id}`);
							target.id = id;
							const resource = await DirectDoc.getResource(target, context);
							assert.strictEqual(resource.getId(), id);
							assert.strictEqual(resource.allowUpdate(title_owner_user, { title: 't' }, context), true);
							const body =
								kind === 'promise'
									? Promise.resolve({ title: 'x' })
									: kind === 'thenable'
										? {
												then(resolve) {
													return Promise.resolve({ title: 'x' }).then(resolve);
												},
											}
										: kind === 'array'
											? [{ id, title: 'x' }]
											: kind === 'null'
												? null
												: 0;
							if (method === 'put') await resource.put(target, body);
							else {
								await resource.update(body, true);
								await resource.save();
							}
						}),
						(error) => error.statusCode === 400 && /requires a record/.test(error.message)
					);
					assert.deepEqual(JSON.parse(JSON.stringify(await DocTable.get(id))), {
						id,
						title: 'seed',
						owner: 'o',
						secret: `${id} secret`,
						extra: 'undeclared',
					});
				});
			}
		}
		it(`refuses a directly authorized thenable PUT (loadAsInstance=${loadAsInstance})`, async function () {
			class DirectDoc extends DocTable {
				static loadAsInstance = loadAsInstance;
			}
			const id = `checked-thenable-${loadAsInstance}`;
			await seed(id);
			const context = { user: title_owner_user };
			await assert.rejects(
				transaction(context, async () => {
					const target = new RequestTarget(`/${id}`);
					target.id = id;
					target.checkPermission = true;
					const resource = await DirectDoc.getResource(target, context);
					await resource.put(target, {
						then(resolve, reject) {
							return Promise.resolve({ title: 'x' }).then(resolve, reject);
						},
					});
				}),
				(error) => error.statusCode === 400 && /requires a record/.test(error.message)
			);
			assert.equal((await DocTable.get(id)).secret, `${id} secret`);
			assert.equal((await DocTable.get(id)).title, 'seed');
		});
		it(`rejects a failed directly authorized PUT (loadAsInstance=${loadAsInstance})`, async function () {
			class DirectDoc extends DocTable {
				static loadAsInstance = loadAsInstance;
			}
			const id = `checked-reject-${loadAsInstance}`;
			await seed(id);
			const context = { user: title_owner_user };
			await assert.rejects(
				transaction(context, async () => {
					const target = new RequestTarget(`/${id}`);
					target.id = id;
					target.checkPermission = true;
					const resource = await DirectDoc.getResource(target, context);
					await resource.put(target, Promise.reject(new SyntaxError('direct body failure')));
				}),
				(error) => error.statusCode === 403 && error.constructor.name === 'AccessViolation'
			);
			assert.equal((await DocTable.get(id)).secret, `${id} secret`);
			assert.equal((await DocTable.get(id)).title, 'seed');
		});
	}

	it('an allowUpdate override receives the resolved body from current dispatch', async function () {
		class PromiseHookDoc extends DocTable {
			allowUpdate(user, data) {
				assert.equal(typeof data.then, 'undefined');
				return data.title !== 'refused';
			}
		}
		await seed('hook-1');
		await PromiseHookDoc.put('hook-1', Promise.resolve({ title: 'accepted' }), asUser());
		await assert.rejects(
			async () => PromiseHookDoc.put('hook-1', Promise.resolve({ title: 'refused' }), asUser()),
			/Unauthorized/
		);
		assert.equal((await DocTable.get('hook-1')).title, 'accepted');
	});

	it('a restricted full put creates a missing record with its primary key', async function () {
		await DocTable.put('new-1', { title: 'created', owner: 'o' }, asUser());
		assert.deepEqual(JSON.parse(JSON.stringify(await DocTable.get('new-1'))), {
			id: 'new-1',
			title: 'created',
			owner: 'o',
		});
	});

	it('a collection put with a body that resolves after dispatch is refused', async function () {
		await seed('array-1');
		const target = new RequestTarget('/');
		target.isCollection = true;
		await assert.rejects(
			async () =>
				DocTable.put(target, Promise.resolve([{ id: 'array-1', title: 't', secret: 'overwritten' }]), asUser()),
			/Unauthorized/
		);
		assert.equal((await DocTable.get('array-1')).secret, 'array-1 secret');
	});

	it('a restricted full put of a non-record root is rejected without changing the record', async function () {
		await seed('root-1');
		for (const body of [[], Buffer.alloc(0)]) {
			await assert.rejects(async () => DocTable.put('root-1', body, asUser()));
		}
		assert.deepEqual(JSON.parse(JSON.stringify(await DocTable.get('root-1'))), {
			id: 'root-1',
			title: 'seed',
			owner: 'o',
			secret: 'root-1 secret',
			extra: 'undeclared',
		});
	});

	it('a restricted full put removes an omitted writable property named like an Object.prototype member', async function () {
		await DocTable.put('proto-1', { id: 'proto-1', title: 'old', toString: 'stale', secret: 'kept' });
		const user = {
			role: {
				permission: {
					attribute_permissions: {
						tables: {
							AttrPermDoc: {
								read: true,
								insert: true,
								update: true,
								delete: false,
								attribute_permissions: [
									{ attribute_name: 'title', read: true, insert: true, update: true },
									{ attribute_name: 'toString', read: true, insert: true, update: true },
								],
							},
						},
					},
				},
			},
		};
		await DocTable.put('proto-1', { title: 'new' }, { user, authorize: true });
		assert.deepEqual(JSON.parse(JSON.stringify(await DocTable.get('proto-1'))), {
			id: 'proto-1',
			title: 'new',
			secret: 'kept',
		});
	});

	for (const loadAsInstance of [true, false]) {
		it(`a body-only id keeps protected attributes (loadAsInstance=${loadAsInstance})`, async function () {
			class BodyDoc extends DocTable {
				static loadAsInstance = loadAsInstance;
			}
			const id = `body-id-${loadAsInstance}`;
			await seed(id);
			await BodyDoc.put({ id, title: 'by body id' }, asUser());
			assert.deepEqual(JSON.parse(JSON.stringify(await DocTable.get(id))), {
				id,
				title: 'by body id',
				secret: `${id} secret`,
				extra: 'undeclared',
			});
		});
	}

	it('a restricted full put of a tracked object stores its values', async function () {
		await seed('tracked-1');
		await DocTable.put('tracked-1', new GenericTrackedObject({ title: 'tracked' }), asUser());
		assert.deepEqual(JSON.parse(JSON.stringify(await DocTable.get('tracked-1'))), {
			id: 'tracked-1',
			title: 'tracked',
			secret: 'tracked-1 secret',
			extra: 'undeclared',
		});
	});

	it('a published message may carry a field named getRecord', async function () {
		const permission = title_owner_user.role.permission.attribute_permissions.tables.AttrPermDoc;
		const user = {
			role: {
				permission: {
					attribute_permissions: {
						tables: {
							AttrPermDoc: {
								...permission,
								attribute_permissions: [
									...permission.attribute_permissions,
									{ attribute_name: 'getRecord', read: true, insert: true, update: true },
								],
							},
						},
					},
				},
			},
		};
		await DocTable.publish('pub-2', { getRecord: 'a value' }, { user, authorize: true });
	});

	it('a tracked payload is checked by the values it carries', async function () {
		await seed('tracked-2');
		await assert.rejects(
			async () => DocTable.put('tracked-2', new GenericTrackedObject({ title: 't', secret: 'overwritten' }), asUser()),
			/Unauthorized/
		);
		await assert.rejects(
			async () => DocTable.patch('tracked-2', new GenericTrackedObject({ secret: 'overwritten' }), asUser()),
			/Unauthorized/
		);
		assert.equal((await DocTable.get('tracked-2')).secret, 'tracked-2 secret');
	});

	it('an override that retries super.put keeps the restriction on the retry', async function () {
		class RetryingDoc extends DocTable {
			put(record, target) {
				super.put(record, target);
				return super.put(record, target);
			}
		}
		await seed('retry-1');
		await RetryingDoc.put('retry-1', { title: 'retried' }, asUser());
		const stored = await DocTable.get('retry-1');
		assert.equal(stored.title, 'retried');
		assert.equal(stored.secret, 'retry-1 secret');
	});

	it('an override that updates the instance before super.put keeps the restriction', async function () {
		class IntermediateUpdateDoc extends DocTable {
			put(record, target) {
				this.update({ owner: 'set by override' });
				return super.put(record, target);
			}
		}
		await seed('override-1');
		await IntermediateUpdateDoc.put('override-1', { title: 'via override' }, asUser());
		const stored = await DocTable.get('override-1');
		assert.equal(stored.title, 'via override');
		assert.equal(stored.secret, 'override-1 secret');
		assert.equal(stored.extra, 'undeclared');
	});

	it('a restricted full put is logged as a patch with its merged value', async function () {
		await seed('log-1');
		await DocTable.put('log-1', { title: 'logged' }, asUser());
		const history = await DocTable.getHistoryOfRecord('log-1');
		const last = history[history.length - 1];
		assert.equal(last.type, 'patch');
		assert.deepEqual(JSON.parse(JSON.stringify(last.value)), {
			id: 'log-1',
			title: 'logged',
			secret: 'log-1 secret',
			extra: 'undeclared',
		});
	});

	it('a static (loadAsInstance = false) table keeps unwritable properties on a full put', async function () {
		class StaticDocTable extends DocTable {
			static loadAsInstance = false;
		}
		await seed('static-1');
		await StaticDocTable.put('static-1', { title: 'static' }, asUser());
		assert.deepEqual(JSON.parse(JSON.stringify(await DocTable.get('static-1'))), {
			id: 'static-1',
			title: 'static',
			secret: 'static-1 secret',
			extra: 'undeclared',
		});
	});

	it('authorizing a publish does not add stored values to the message', async function () {
		await seed('pub-1');
		const permission = title_owner_user.role.permission.attribute_permissions.tables.AttrPermDoc;
		const user = {
			role: {
				permission: {
					attribute_permissions: {
						tables: {
							AttrPermDoc: {
								...permission,
								attribute_permissions: [
									...permission.attribute_permissions,
									{ attribute_name: 'secret', read: false, insert: false, update: false },
								],
							},
						},
					},
				},
			},
		};
		const subscription = await DocTable.subscribe('pub-1');
		const received = [];
		const reading = (async () => {
			for await (const event of subscription) {
				if (event.type !== 'message') continue;
				received.push(event.value);
				break;
			}
		})();
		let deadline;
		try {
			await DocTable.publish('pub-1', { title: 'message' }, { user, authorize: true });
			await Promise.race([
				reading,
				new Promise((_, reject) => {
					deadline = setTimeout(() => reject(new Error('no message delivered')), 5000);
				}),
			]);
		} finally {
			clearTimeout(deadline);
			subscription.return?.();
		}
		assert.deepEqual(JSON.parse(JSON.stringify(received[0])), { title: 'message' });
	});

	it('a full put without attribute permissions still replaces the whole record', async function () {
		await seed('admin-1');
		await DocTable.put('admin-1', { title: 'replaced' });
		assert.deepEqual({ ...(await DocTable.get('admin-1')) }, { id: 'admin-1', title: 'replaced' });
	});
});

describe('Primary key grant edge cases (harper#3284)', () => {
	let KeyTable;
	const roleWith = (attribute_permissions) => ({
		role: {
			permission: {
				attribute_permissions: {
					tables: {
						AttrPermKey: { read: true, insert: true, update: true, delete: false, attribute_permissions },
					},
				},
			},
		},
	});
	before(async function () {
		setupTestDBPath();
		setMainIsWorker(true);
		KeyTable = table({
			table: 'AttrPermKey',
			database: 'attribute_permissions',
			attributes: [
				{ name: 'id', isPrimaryKey: true },
				{ name: 'title' },
				{ name: 'secret', type: 'String', nullable: false },
				{ name: '__createdtime__' },
			],
		});
		await KeyTable.put('k-1', { id: 'k-1', title: 'seed', secret: 'kept' });
	});

	it('an explicitly listed primary key keeps its listed access', async function () {
		const user = roleWith([
			{ attribute_name: 'id', read: false, insert: false, update: false },
			{ attribute_name: 'title', read: true, insert: true, update: true },
		]);
		const request = { user, authorize: true, id: 'k-1' };
		assert.deepEqual(JSON.parse(JSON.stringify(await KeyTable.get(request, request))), { title: 'seed' });
		await assert.rejects(
			async () => KeyTable.put('k-1', { id: 'k-1', title: 't' }, { user, authorize: true }),
			/Unauthorized/
		);
	});

	for (const loadAsInstance of [true, false]) {
		it(`legacy full update preserves an omitted required field (loadAsInstance=${loadAsInstance})`, async function () {
			class LegacyKey extends KeyTable {
				static loadAsInstance = loadAsInstance;
			}
			const id = `legacy-required-${loadAsInstance}`;
			await KeyTable.put(id, { id, title: 'seed', secret: 'kept' });
			const before = JSON.parse(JSON.stringify(await KeyTable.get(id)));
			const user = roleWith([{ attribute_name: 'title', read: true, insert: true, update: true }]);
			const context = { user };
			const payload = { title: 'legacy' };
			await transaction(context, async () => {
				const target = new RequestTarget(`/${id}`);
				target.id = id;
				const resource = await LegacyKey.getResource(target, context);
				assert.strictEqual(resource.getId(), id);
				assert.strictEqual(resource.allowUpdate(user, payload, context), true);
				await resource.update(payload, true);
				await resource.save();
			});
			assert.deepEqual(JSON.parse(JSON.stringify(await KeyTable.get(id))), { ...before, title: 'legacy' });
			assert.deepEqual(payload, { title: 'legacy' });
		});
	}

	it('a timestamp-only update grant does not grant primary key update', async function () {
		const user = roleWith([
			{ attribute_name: '__updatedtime__', read: false, insert: true, update: true },
			{ attribute_name: 'title', read: true, insert: false, update: false },
		]);
		const request = { user, authorize: true, id: 'k-1' };
		assert.equal((await KeyTable.get(request, request)).id, 'k-1');
		await assert.rejects(async () => KeyTable.put('k-1', { id: 'k-1' }, { user, authorize: true }), /Unauthorized/);
	});

	it('a full put need not carry a required attribute the role cannot update', async function () {
		const user = roleWith([{ attribute_name: 'title', read: true, insert: true, update: true }]);
		await KeyTable.put('k-1', { title: 'required kept' }, { user, authorize: true });
		const stored = await KeyTable.get('k-1');
		assert.equal(stored.title, 'required kept');
		assert.equal(stored.secret, 'kept');
	});

	it('a restricted full put creating a record still requires attributes the role cannot write', async function () {
		const user = roleWith([{ attribute_name: 'title', read: true, insert: true, update: true }]);
		await assert.rejects(
			async () => KeyTable.put('k-new', { title: 'no secret' }, { user, authorize: true }),
			/secret/
		);
		assert.equal(await KeyTable.get('k-new'), undefined);
	});

	it('a repeated attribute name takes its last entry for the primary key grant', async function () {
		for (const [first, last, keyUpdatable] of [
			[true, false, false],
			[false, true, true],
		]) {
			const user = roleWith([
				{ attribute_name: 'title', read: true, insert: true, update: first },
				{ attribute_name: 'title', read: true, insert: true, update: last },
			]);
			const write = async () => KeyTable.put('k-1', { id: 'k-1' }, { user, authorize: true });
			if (keyUpdatable) await write();
			else await assert.rejects(write, /Unauthorized/);
		}
	});

	it('a restricted full put keeps the created time even when the role lists it as updatable', async function () {
		const created = (await KeyTable.get('k-1')).__createdtime__;
		assert.ok(created > 0);
		const user = roleWith([
			{ attribute_name: 'title', read: true, insert: true, update: true },
			{ attribute_name: '__createdtime__', read: true, insert: true, update: true },
		]);
		await KeyTable.put('k-1', { title: 'timestamped' }, { user, authorize: true });
		assert.equal((await KeyTable.get('k-1')).__createdtime__, created);
		await KeyTable.put('k-1', { title: 'timestamped', __createdtime__: 0 }, { user, authorize: true });
		assert.equal((await KeyTable.get('k-1')).__createdtime__, created);
	});

	it("a request's attribute restriction applies to a later full put on the same instance", async function () {
		const user = roleWith([{ attribute_name: 'title', read: true, insert: true, update: true }]);
		await KeyTable.put('k-2', { id: 'k-2', title: 'seed', secret: 'kept' });
		const context = { user };
		await transaction(context, async () => {
			const resource = await KeyTable.getResource('k-2', context);
			assert.ok(resource.allowUpdate(user, { title: 'patched' }, context));
			await resource.patch({ id: 'k-2' }, { title: 'patched' });
			await resource.put({ id: 'k-2' }, { title: 'replaced' });
		});
		const stored = await KeyTable.get('k-2');
		assert.equal(stored.title, 'replaced');
		assert.equal(stored.secret, 'kept');
	});

	it('an attribute-restricted role cannot write an array body, even through an attribute named like an index', async function () {
		const user = roleWith([
			{ attribute_name: '0', read: true, insert: true, update: true },
			{ attribute_name: 'title', read: true, insert: true, update: true },
		]);
		const target = new RequestTarget('/');
		target.isCollection = true;
		await assert.rejects(
			async () => KeyTable.put(target, [{ id: 'k-1', title: 't', secret: 'overwritten' }], { user, authorize: true }),
			/Unauthorized/
		);
		assert.equal((await KeyTable.get('k-1')).secret, 'kept');
	});
});

describe('Attribute permissions on a keyless table (harper#3284)', () => {
	let Keyless, user;
	before(async function () {
		setupTestDBPath();
		setMainIsWorker(true);
		Keyless = table({
			table: 'AttrPermKeyless',
			database: 'attribute_permissions',
			schemaDefined: true,
			attributes: [
				{ name: 'title', type: 'String' },
				{ name: 'secret', type: 'String' },
			],
		});
		user = {
			role: {
				permission: {
					attribute_permissions: {
						tables: {
							AttrPermKeyless: {
								read: true,
								insert: true,
								update: true,
								delete: false,
								attribute_permissions: [{ attribute_name: 'title', read: true, insert: true, update: true }],
							},
						},
					},
				},
			},
		};
	});

	it('grants no primary key and still reads and refuses as listed', async function () {
		const id = await Keyless.post({ title: 'keyless', secret: 'kept' });
		const request = { user, authorize: true, id };
		assert.deepEqual(JSON.parse(JSON.stringify(await Keyless.get(request, request))), { title: 'keyless' });
		await assert.rejects(
			async () => Keyless.patch(id, { undefined: 'overwritten' }, { user, authorize: true }),
			/Unauthorized/
		);
	});

	for (const method of ['put', 'patch']) {
		it(`a ${method} creating a keyless record needs no primary-key grant`, async function () {
			const id = `keyless-${method}`;
			await Keyless[method](id, { title: 'created' }, { user, authorize: true });
			assert.equal((await Keyless.get(id)).title, 'created');
		});
	}

	it('a sealed table accepts a restricted full put when the role lists an undeclared attribute', async function () {
		const Sealed = table({
			table: 'AttrPermSealed',
			database: 'attribute_permissions',
			sealed: true,
			attributes: [{ name: 'id', isPrimaryKey: true }, { name: 'title' }, { name: 'secret' }],
		});
		await Sealed.put('s-1', { id: 's-1', title: 'old', secret: 'kept' });
		const sealedUser = {
			role: {
				permission: {
					attribute_permissions: {
						tables: {
							AttrPermSealed: {
								read: true,
								insert: true,
								update: true,
								delete: false,
								attribute_permissions: [
									{ attribute_name: 'title', read: true, insert: true, update: true },
									{ attribute_name: 'dropped', read: true, insert: true, update: true },
								],
							},
						},
					},
				},
			},
		};
		await Sealed.put('s-1', { title: 'new' }, { user: sealedUser, authorize: true });
		assert.deepEqual(JSON.parse(JSON.stringify(await Sealed.get('s-1'))), { id: 's-1', title: 'new', secret: 'kept' });
	});

	it('a restricted full put omitting a required attribute the role may update is rejected', async function () {
		const Required = table({
			table: 'AttrPermRequired',
			database: 'attribute_permissions',
			attributes: [
				{ name: 'id', isPrimaryKey: true },
				{ name: 'title', type: 'String', nullable: false },
				{ name: 'note' },
			],
		});
		await Required.put('r-1', { id: 'r-1', title: 'kept', note: 'n' });
		const requiredUser = {
			role: {
				permission: {
					attribute_permissions: {
						tables: {
							AttrPermRequired: {
								read: true,
								insert: true,
								update: true,
								delete: false,
								attribute_permissions: [
									{ attribute_name: 'title', read: true, insert: true, update: true },
									{ attribute_name: 'note', read: true, insert: true, update: true },
								],
							},
						},
					},
				},
			},
		};
		await assert.rejects(
			async () => Required.put('r-1', { note: 'changed' }, { user: requiredUser, authorize: true }),
			/title is required/
		);
		assert.equal((await Required.get('r-1')).title, 'kept');
	});

	it('a sealed table grants no primary key from an undeclared listed attribute', async function () {
		const Sealed = table({
			table: 'AttrPermSealedKey',
			database: 'attribute_permissions',
			sealed: true,
			attributes: [{ name: 'id', isPrimaryKey: true }, { name: 'title' }],
		});
		await Sealed.put('sk-1', { id: 'sk-1', title: 'hidden' });
		const user = {
			role: {
				permission: {
					attribute_permissions: {
						tables: {
							AttrPermSealedKey: {
								read: true,
								insert: false,
								update: false,
								delete: false,
								attribute_permissions: [{ attribute_name: 'dropped', read: true, insert: false, update: false }],
							},
						},
					},
				},
			},
		};
		const request = { user, authorize: true, id: 'sk-1' };
		assert.deepEqual(JSON.parse(JSON.stringify(await Sealed.get(request, request))), {});
	});
});
