const assert = require('node:assert');
const { runInNewContext } = require('node:vm');
const { setTimeout: delay } = require('node:timers/promises');
const { cloneDeep } = require('lodash');
const { setupTestDBPath } = require('../testUtils.js');
const { table } = require('#src/resources/databases');
const { Resource } = require('#src/resources/Resource');
const { transaction } = require('#src/resources/transaction');
const {
	RequestTarget,
	markDispatchTarget,
	dispatchTarget,
	copyQueryTarget,
	copyQueryConditions,
	copySelection,
	materializeQueryConditions,
	queryIdParts,
	setLoadedFromSource,
	CLONE_QUERY,
} = require('#src/resources/RequestTarget');
const { AccessViolation } = require('#src/utility/errors/hdbError');
const { getWorkerIndex, setMainIsWorker } = require('#src/server/threads/manageThreads');

const database = 'delegated_query_reuse';
const AUTHORIZATION_SELECT = Symbol.for('harper.authorizationSelect');
const broadUser = {
	role: {
		permission: {
			[database]: { tables: { Employee: { read: true }, Department: { read: true }, Label: { read: true } } },
		},
	},
};
const restrictedUser = {
	role: {
		permission: {
			[database]: {
				tables: {
					Employee: { read: true },
					Department: {
						read: true,
						attribute_permissions: [
							{ attribute_name: 'id', read: true },
							{ attribute_name: 'label', read: true },
						],
					},
					Label: { read: true },
				},
			},
		},
	},
};
const ORDERS = [
	['broad then restricted', [broadUser, restrictedUser, broadUser]],
	['restricted then broad', [restrictedUser, broadUser, restrictedUser]],
];
const expected = (user) => ({
	id: 'e1',
	name: 'Ada',
	department: { id: 'd1', label: 'Engineering', ...(user === broadUser ? { secret: 'payroll' } : {}) },
});
const authoredSelect = () => ['id', 'name', { name: 'department', select: ['id', 'label', 'secret'] }];
const searchRoot = (extra) => ({
	conditions: [{ attribute: 'id', value: 'e1' }],
	select: authoredSelect(),
	checkPermission: true,
	...extra,
});
const plain = (value) => JSON.parse(JSON.stringify(value));

async function rows(results) {
	const collected = [];
	for await (const row of await results) collected.push(plain(row));
	return collected;
}
async function one(results) {
	const collected = await rows(results);
	assert.strictEqual(collected.length, 1, JSON.stringify(collected));
	return collected[0];
}
function assertAuthored(root) {
	assert.strictEqual(root.checkPermission, true, 'checkPermission');
	assert.deepStrictEqual(plain(root.select), authoredSelect(), 'select');
	assert.deepStrictEqual(Object.getOwnPropertySymbols(root), [], 'authorization symbols');
}

describe('delegated reads reusing one query object', function () {
	this.timeout(30000);
	let Department, Employee, FalseModeEmployee, Label, FalseModeLabel, DelegatingLabel, previousMainIsWorker;
	let sourceLoads = 0;
	before(async function () {
		setupTestDBPath();
		previousMainIsWorker = getWorkerIndex() === 0;
		setMainIsWorker(true);
		Department = table({
			database,
			table: 'Department',
			attributes: [
				{ name: 'id', type: 'ID', isPrimaryKey: true },
				{ name: 'label', type: 'String' },
				{ name: 'secret', type: 'String' },
			],
		});
		Employee = table({
			database,
			table: 'Employee',
			audit: true,
			attributes: [
				{ name: 'id', type: 'ID', isPrimaryKey: true },
				{ name: 'name', type: 'String' },
				{ name: 'departmentId', type: 'ID', indexed: true },
				{
					name: 'department',
					relationship: { from: 'departmentId' },
					type: 'Department',
					definition: { tableClass: Department },
				},
			],
		});
		FalseModeEmployee = class extends Employee {
			static loadAsInstance = false;
		};
		Label = table({
			database,
			table: 'Label',
			attributes: [
				{ name: 'id', type: 'ID', isPrimaryKey: true },
				{ name: 'text', type: 'String' },
			],
		});
		Label.sourcedFrom({
			get(id) {
				sourceLoads++;
				return { id, text: `label ${id}` };
			},
		});
		FalseModeLabel = class extends Label {
			static loadAsInstance = false;
		};
		DelegatingLabel = class extends Resource {
			allowRead() {
				return true;
			}
			get(target) {
				target.checkPermission = true;
				return Label.get(target, this.getContext());
			}
		};
		await Department.put('d1', { id: 'd1', label: 'Engineering', secret: 'payroll' });
		await Employee.put('e1', { id: 'e1', name: 'Ada', departmentId: 'd1' });
		await Employee.put('50% off', { id: '50% off', name: 'Ada', departmentId: 'd1' });
	});
	after(function () {
		if (previousMainIsWorker !== undefined) setMainIsWorker(previousMainIsWorker);
	});

	it('keeps internal plain transport ownership out of its shape and copies', function () {
		const target = { select: ['id'], conditions: [] };
		const keys = Reflect.ownKeys(target);
		assert.strictEqual(markDispatchTarget(target), target);
		assert.strictEqual(dispatchTarget(target), target);
		assert.deepStrictEqual(Reflect.ownKeys(target), keys);
		assert.strictEqual(Object.getPrototypeOf(target), Object.prototype);
		const copy = copyQueryTarget(target);
		assert.notStrictEqual(dispatchTarget(copy), copy);
	});

	it('admits the original REST target without an authorization copy', async function () {
		const target = markDispatchTarget(new RequestTarget('/e1'));
		class TransportResource extends Resource {
			allowRead(_user, query) {
				assert.strictEqual(query, target);
				return true;
			}
			get(query) {
				assert.strictEqual(query, target);
				return 'allowed';
			}
		}
		assert.strictEqual(await TransportResource.get(target, { authorize: true }), 'allowed');
	});

	it('admits an owned plain GraphQL root without copying or changing mapped IDs', async function () {
		const target = markDispatchTarget({ select: [], conditions: [] });
		class MappingResource extends Resource {
			static directURLMapping = true;
			allowRead(_user, query) {
				assert.strictEqual(query, target);
				return true;
			}
			search(query) {
				assert.strictEqual(query, target);
				return [{ resourceId: this.getId(), targetId: query.id }];
			}
		}
		assert.deepStrictEqual(await MappingResource.search(target, { authorize: true }), [
			{ resourceId: undefined, targetId: undefined },
		]);
	});

	it('scans an owned replay ID prefix without reading condition values', function () {
		let reads = 0;
		const condition = {
			attribute: 'id',
			get value() {
				reads++;
				return 'e1';
			},
		};
		const root = copyQueryTarget({
			*[Symbol.iterator]() {
				yield 'e1';
				yield condition;
			},
		});
		assert.deepStrictEqual(queryIdParts(root), ['e1']);
		assert.strictEqual(reads, 0);
	});

	it('rejects a self-referential owned replay without spinning', function () {
		const source = { *[Symbol.iterator]() {} };
		const copy = copyQueryConditions(source);
		source[Symbol.iterator] = copy[Symbol.iterator];
		assert.throws(() => materializeQueryConditions(copy), RangeError);
	});

	it('retains iterator error identity when scanning a copied root', function () {
		const error = new Error('failed root iterator');
		const iterator = (function* () {
			yield 'e1';
			throw error;
		})();
		const root = copyQueryTarget({ [Symbol.iterator]: () => iterator });
		for (let attempt = 0; attempt < 2; attempt++)
			assert.throws(
				() => queryIdParts(root),
				(actual) => actual === error
			);
	});

	for (const owned of [false, true]) {
		it(`keeps a one-shot snapshot private when materializing (owned=${owned})`, function () {
			const original = [{ conditions: [{ attribute: 'name', value: ['Ada', 'Grace'] }] }];
			const iterator = (function* () {
				yield* original;
			})();
			const source = { [Symbol.iterator]: () => iterator };
			const target = owned ? copyQueryTarget(source) : source;
			const first = materializeQueryConditions(target);
			first[0].conditions[0].value.push('changed');
			first.splice(0, 1);
			first.push({ attribute: 'id', value: 'missing' });
			assert.deepStrictEqual(materializeQueryConditions(target), [
				{ conditions: [{ attribute: 'name', value: ['Ada', 'Grace'] }] },
			]);
		});
	}

	it('keeps nested replay containers independent on every iteration', function () {
		const original = [
			{
				conditions: [{ attribute: ['nested'], value: [1, 2] }],
				chainedConditions: [{ attribute: ['chain'], value: [3, 4] }],
			},
			['id', ['e1', 'e2']],
		];
		const source = (function* () {
			yield* original;
		})();
		const wrapped = copyQueryConditions(copyQueryConditions(source));
		const first = [...wrapped];
		const second = [...wrapped];
		first[0].conditions[0].attribute.push('changed');
		first[0].conditions[0].value[0] = 10;
		first[0].chainedConditions[0].attribute[0] = 'changed';
		first[0].chainedConditions[0].value.push(5);
		first[1][1].push('e3');
		assert.deepStrictEqual(second, original);
		assert.deepStrictEqual([...wrapped], original);
	});

	for (const placement of ['root', 'conditions']) {
		for (const descriptor of ['data', 'accessor']) {
			it(`reads a replaced iterator through nested ${placement} copies (${descriptor})`, function () {
				let calls = 0;
				const source = {
					[Symbol.iterator]: function* () {
						calls++;
						yield { attribute: 'id', value: 'e1' };
					},
				};
				const first = placement === 'root' ? copyQueryTarget(source) : copyQueryConditions(source);
				let method = first[Symbol.iterator];
				if (descriptor === 'accessor') Object.defineProperty(first, Symbol.iterator, { get: () => method });
				const second = placement === 'root' ? copyQueryTarget(first) : copyQueryConditions(first);
				assert.deepStrictEqual([...first], [{ attribute: 'id', value: 'e1' }]);
				assert.strictEqual(calls, 1);
				const restricted = function* () {
					yield { attribute: 'id', value: 'restricted' };
				};
				if (descriptor === 'accessor') method = restricted;
				else first[Symbol.iterator] = restricted;
				assert.deepStrictEqual([...second], [{ attribute: 'id', value: 'restricted' }]);
				assert.strictEqual(calls, 1);
			});
		}
	}

	for (const proxied of [false, true]) {
		it(`retains hidden selection controls on a sparse array (proxy=${proxied})`, function () {
			const source = ['id'];
			source.length = 3;
			source[2] = 'name';
			Object.defineProperty(source, 'asArray', { value: true, enumerable: false });
			const input = proxied ? new Proxy(source, { ownKeys: () => ['0', '2', 'asArray', 'length'] }) : source;
			const copy = copySelection(input, true);
			assert.strictEqual(copy.asArray, true);
			assert.strictEqual(Object.getOwnPropertyDescriptor(copy, 'asArray').enumerable, false);
			assert.strictEqual(copy[0], 'id');
			assert.strictEqual(copy[2], 'name');
		});
	}

	it('retains selection metadata created while reading an array entry', function () {
		const source = ['id'];
		Object.defineProperty(source, '0', {
			get() {
				source.asArray = true;
				return 'id';
			},
		});
		const copy = copySelection(source, true);
		assert.strictEqual(copy.asArray, true);
		assert.strictEqual(copy[0], 'id');
	});

	it('materializes owned replays into independent arrays', function () {
		const original = [{ attribute: ['nested'], value: ['e1', 'e2'] }];
		const wrapped = copyQueryConditions(
			(function* () {
				yield* original;
			})()
		);
		const first = materializeQueryConditions(wrapped);
		const second = materializeQueryConditions(wrapped);
		assert.ok(Array.isArray(first));
		first[0].attribute.push('changed');
		first[0].value.push('changed');
		assert.deepStrictEqual(second, original);
		assert.deepStrictEqual(materializeQueryConditions(wrapped), original);
	});

	it('does not let a replay function call property bypass detached conditions', function () {
		const original = [{ attribute: 'id', value: ['e1', 'e2'] }];
		const wrapped = copyQueryConditions(
			(function* () {
				yield* original;
			})()
		);
		wrapped[Symbol.iterator].call = () => original.values();
		const copied = copyQueryConditions(wrapped);
		const first = [...copied];
		first[0].value.push('changed');
		assert.deepStrictEqual(original, [{ attribute: 'id', value: ['e1', 'e2'] }]);
		assert.deepStrictEqual([...copied], original);
	});

	it('rethrows the original iterator failure through nested replay wrappers', function () {
		const error = new Error('nested iterator failure');
		const source = (function* () {
			yield { attribute: 'id', value: 'e1' };
			throw error;
		})();
		const wrapped = copyQueryConditions(copyQueryConditions(source));
		for (let attempt = 0; attempt < 2; attempt++)
			assert.throws(
				() => [...wrapped],
				(actual) => actual === error
			);
	});

	for (const [mode, getTable] of [
		['default mode', () => Employee],
		['loadAsInstance = false', () => FalseModeEmployee],
	]) {
		describe(mode, function () {
			for (const [shape, create] of [
				['object', () => ({})],
				['array', () => []],
				['RequestTarget', () => new RequestTarget()],
			]) {
				it(`preserves non-enumerable query controls on a ${shape}`, async function () {
					const root = Object.defineProperties(create(), {
						conditions: { value: [{ attribute: 'id', value: 'e1' }] },
						select: { value: authoredSelect() },
						checkPermission: { value: true },
					});
					for (const user of [broadUser, restrictedUser, broadUser])
						assert.deepStrictEqual(await one(getTable().search(root, { user })), expected(user));
					assertAuthored(root);
				});
			}

			it('preserves an inherited row filter over an ancestor default', async function () {
				class BaseQuery {}
				BaseQuery.prototype.rowFilter = null;
				class Query extends BaseQuery {
					[CLONE_QUERY]() {
						return new Query();
					}
					rowFilter(record) {
						return record.id === 'e1';
					}
				}
				const root = Object.assign(new Query(), {
					conditions: [],
					select: ['id'],
					checkPermission: true,
				});
				for (let attempt = 0; attempt < 2; attempt++)
					assert.deepStrictEqual(await rows(getTable().search(root, { user: broadUser })), [{ id: 'e1' }]);
				assert.strictEqual(Object.hasOwn(root, 'rowFilter'), false);
				assert.strictEqual(typeof root.rowFilter, 'function');
			});

			it('retains a non-enumerable filter on collection delete', async function () {
				const Store = table({
					database,
					table: `HiddenDelete${mode.replaceAll(/[^a-z]/gi, '')}`,
					attributes: [{ name: 'id', isPrimaryKey: true }],
				});
				class Delete extends Store {
					static loadAsInstance = getTable().loadAsInstance;
					allowDelete() {
						return true;
					}
				}
				await Store.put('keep', { id: 'keep' });
				const root = Object.defineProperty({ id: null, isCollection: true, checkPermission: true }, 'conditions', {
					value: [{ attribute: 'id', value: 'missing' }],
				});
				await Delete.delete(root, { user: broadUser });
				assert.strictEqual((await Store.get('keep')).id, 'keep');
				assert.strictEqual(root.conditions[0].value, 'missing');
			});

			it('keeps caller entries detached when a native iterator getter changes', async function () {
				const original = [
					{ attribute: 'id', value: 'e1' },
					{ attribute: 'name', value: 'Ada' },
				];
				const target = new URLSearchParams('id=e1&name=Ada');
				target.select = ['id'];
				let reads = 0;
				Object.defineProperty(target, Symbol.iterator, {
					get() {
						return ++reads <= 2 ? URLSearchParams.prototype[Symbol.iterator] : () => original.values();
					},
				});
				const instance = new (getTable())(undefined, { user: broadUser });
				assert.deepStrictEqual(await rows(instance.search(target)), [{ id: 'e1' }]);
				assert.deepStrictEqual(original, [
					{ attribute: 'id', value: 'e1' },
					{ attribute: 'name', value: 'Ada' },
				]);
			});

			it('does not clone predicates while scanning iterable ID components', async function () {
				let reads = 0;
				const condition = {
					attribute: 'id',
					get value() {
						reads++;
						return 'e1';
					},
				};
				const iterator = (function* () {
					yield condition;
				})();
				const root = { [Symbol.iterator]: () => iterator, select: ['id'], checkPermission: true };
				assert.deepStrictEqual(await rows(getTable().search(root, { user: broadUser })), [{ id: 'e1' }]);
				assert.strictEqual(reads, 1);
			});

			it('forwards a dispatch copy without cloning predicates for its ID scan', async function () {
				let reads = 0;
				const condition = {
					attribute: 'id',
					get value() {
						reads++;
						return 'e1';
					},
				};
				const iterator = (function* () {
					yield condition;
				})();
				const root = { [Symbol.iterator]: () => iterator, select: ['id'], checkPermission: true };
				class Forward extends Resource {
					allowRead() {
						return true;
					}
					search(target) {
						assert.notStrictEqual(target, root);
						target.checkPermission = true;
						return getTable().search(target, this.getContext());
					}
				}
				assert.deepStrictEqual(await rows(Forward.search(root, { user: broadUser })), [{ id: 'e1' }]);
				assert.strictEqual(reads, 1);
			});

			it('keeps a nested iterable collection delete scoped to its predicates', async function () {
				const Store = table({
					database,
					table: `NestedDelete${mode.replaceAll(/[^a-z]/gi, '')}`,
					attributes: [{ name: 'id', isPrimaryKey: true }],
				});
				class Delete extends Store {
					static loadAsInstance = getTable().loadAsInstance;
					allowDelete() {
						return true;
					}
				}
				await Store.put('keep', { id: 'keep' });
				const conditions = (function* () {
					yield { attribute: 'id', value: 'missing' };
				})();
				const root = { id: null, isCollection: true, checkPermission: true, conditions };
				await Delete.delete(copyQueryTarget(copyQueryTarget(root)), { user: broadUser });
				assert.strictEqual((await Store.get('keep')).id, 'keep');
			});

			it('reuses one-shot condition iterators without widening the next read', async function () {
				const conditions = (function* () {
					yield { attribute: 'id', value: 'e1' };
				})();
				const root = { conditions, select: authoredSelect(), checkPermission: true };
				for (const user of [broadUser, restrictedUser, broadUser])
					assert.deepStrictEqual(await one(getTable().search(root, { user })), expected(user));
				assert.strictEqual(root.conditions, conditions);
			});

			for (const placement of ['root', 'conditions']) {
				it(`reuses an iterable returning one cached iterator at ${placement}`, async function () {
					const iterator = (function* () {
						yield { attribute: 'id', value: 'e1' };
					})();
					const iterable = { [Symbol.iterator]: () => iterator };
					const root = { select: authoredSelect(), checkPermission: true };
					if (placement === 'root') root[Symbol.iterator] = iterable[Symbol.iterator];
					else root.conditions = iterable;
					for (const user of [broadUser, restrictedUser, broadUser])
						assert.deepStrictEqual(await one(getTable().search(root, { user })), expected(user));
				});
			}

			for (const placement of ['root', 'conditions']) {
				it(`reads a next-only iterator at ${placement}`, async function () {
					const iterable = {
						[Symbol.iterator]() {
							let done = false;
							return {
								next() {
									if (done) return { done: true };
									done = true;
									return { done: false, value: { attribute: 'id', value: 'e1' } };
								},
							};
						},
					};
					const root = { select: authoredSelect(), checkPermission: true };
					if (placement === 'root') root[Symbol.iterator] = iterable[Symbol.iterator];
					else root.conditions = iterable;
					for (const user of [broadUser, restrictedUser, broadUser])
						assert.deepStrictEqual(await one(getTable().search(root, { user })), expected(user));
				});
			}

			it('retains a next-only iterable filter on collection delete', async function () {
				const Store = getTable();
				class Delete extends Store {
					static loadAsInstance = Store.loadAsInstance;
					allowDelete() {
						return true;
					}
				}
				const conditions = {
					[Symbol.iterator]() {
						let done = false;
						return {
							next() {
								if (done) return { done: true };
								done = true;
								return { done: false, value: { attribute: 'id', value: 'missing' } };
							},
						};
					},
				};
				await Store.put('keep-next-only', { id: 'keep-next-only' });
				await Delete.delete({ id: null, isCollection: true, checkPermission: true, conditions }, { user: broadUser });
				assert.strictEqual((await Store.get('keep-next-only')).id, 'keep-next-only');
			});

			for (const placement of ['root', 'conditions']) {
				it(`retains cached iterator predicates on trusted reads at ${placement}`, async function () {
					let done = false;
					const iterator = {
						next() {
							if (done) return { done: true };
							done = true;
							return { done: false, value: { attribute: 'id', value: 'e1' } };
						},
					};
					const iterable = { [Symbol.iterator]: () => iterator };
					const root = { select: authoredSelect() };
					if (placement === 'root') root[Symbol.iterator] = iterable[Symbol.iterator];
					else root.conditions = iterable;
					for (let read = 0; read < 3; read++)
						assert.deepStrictEqual(await one(getTable().search(root, { user: broadUser })), expected(broadUser));
					assert.strictEqual(root.checkPermission, undefined);
				});
			}

			for (const placement of ['root', 'conditions']) {
				it(`reads changed predicates from fresh iterators at ${placement}`, async function () {
					let id = 'e1';
					const iterable = { [Symbol.iterator]: () => [{ attribute: 'id', value: id }][Symbol.iterator]() };
					const root = { select: authoredSelect(), checkPermission: true };
					if (placement === 'root') root[Symbol.iterator] = iterable[Symbol.iterator];
					else root.conditions = iterable;
					for (const nextId of ['e1', '50% off', 'e1']) {
						id = nextId;
						assert.deepStrictEqual(await one(getTable().search(root, { user: broadUser })), {
							...expected(broadUser),
							id,
						});
					}
				});
			}

			it('replays a one-shot iterator returned by a private-field getter', async function () {
				class Query {
					#conditions = (function* () {
						yield { attribute: 'id', value: 'e1' };
					})();
					get conditions() {
						return this.#conditions;
					}
					select = authoredSelect();
					checkPermission = true;
				}
				const root = new Query();
				for (const user of [broadUser, restrictedUser, broadUser])
					assert.deepStrictEqual(await one(getTable().search(root, { user })), expected(user));
			});

			it('rejects reentrant replay while retaining the completed snapshot', async function () {
				let reentrantChecks = 0;
				const root = { select: authoredSelect(), checkPermission: true };
				root.conditions = (function* () {
					assert.throws(() => [...copyQueryTarget(root).conditions], /while it is running/);
					reentrantChecks++;
					yield { attribute: 'id', value: 'e1' };
				})();
				for (const user of [broadUser, restrictedUser, broadUser])
					assert.deepStrictEqual(await one(getTable().search(root, { user })), expected(user));
				assert.strictEqual(reentrantChecks, 1);
			});

			it('keeps condition iterator failures closed on reuse', async function () {
				const failed = {
					conditions: (function* () {
						yield { attribute: 'id', value: 'e1' };
						throw new Error('iterator failed');
					})(),
					checkPermission: true,
				};
				for (const user of [broadUser, restrictedUser])
					await assert.rejects(async () => one(getTable().search(failed, { user })));
			});

			for (const [shape, Base] of [
				['class', class {}],
				['RequestTarget subclass', RequestTarget],
			]) {
				it(`reads an iterator getter on a query ${shape}`, async function () {
					class Query extends Base {
						#conditions = [{ attribute: 'id', value: 'e1' }];
						select = authoredSelect();
						checkPermission = true;
						get [Symbol.iterator]() {
							return function () {
								return this.#conditions[Symbol.iterator]();
							};
						}
					}
					const root = new Query();
					for (const user of [broadUser, restrictedUser, broadUser])
						assert.deepStrictEqual(await one(getTable().search(root, { user })), expected(user));
					assertAuthored(root);
				});

				it(`reads a private-field iterator on a query ${shape}`, async function () {
					class Query extends Base {
						#conditions = [{ attribute: 'id', value: 'e1' }];
						select = authoredSelect();
						checkPermission = true;
						[Symbol.iterator]() {
							return this.#conditions[Symbol.iterator]();
						}
					}
					const root = new Query();
					for (const user of [broadUser, restrictedUser, broadUser])
						assert.deepStrictEqual(await one(getTable().search(root, { user })), expected(user));
					assertAuthored(root);
				});
			}

			for (const [order, users] of ORDERS) {
				it(`search with one plain query object, ${order}`, async function () {
					const root = searchRoot();
					for (const user of users)
						assert.deepStrictEqual(await one(getTable().search(root, { user })), expected(user));
					assertAuthored(root);
				});

				it(`get with one plain query object, ${order}`, async function () {
					const root = { id: 'e1', select: authoredSelect(), checkPermission: true };
					for (const user of users) assert.deepStrictEqual(plain(await getTable().get(root, { user })), expected(user));
					assertAuthored(root);
				});

				it(`search with one RequestTarget, ${order}`, async function () {
					const root = new RequestTarget('?id=e1&id=e1');
					root.select = authoredSelect();
					root.checkPermission = true;
					for (const user of users)
						assert.deepStrictEqual(await one(getTable().search(root, { user })), expected(user));
					assertAuthored(root);
					assert.strictEqual(root.toString(), '?id=e1&id=e1');
					assert.deepStrictEqual(root.getAll('id'), ['e1', 'e1']);
				});

				it(`search with one array of conditions, ${order}`, async function () {
					const root = Object.assign([{ attribute: 'id', value: 'e1' }], {
						select: authoredSelect(),
						checkPermission: true,
					});
					for (const user of users)
						assert.deepStrictEqual(await one(getTable().search(root, { user })), expected(user));
					assertAuthored(root);
					assert.deepStrictEqual(plain([...root]), [{ attribute: 'id', value: 'e1' }]);
				});

				it(`get with one programmatic RequestTarget, ${order}`, async function () {
					const root = new RequestTarget();
					root.id = '50% off';
					root.append('tag', 'a');
					root.append('tag', 'b');
					root.set('note', '100%');
					root.select = authoredSelect();
					root.checkPermission = true;
					for (const user of users)
						assert.deepStrictEqual(plain(await getTable().get(root, { user })), { ...expected(user), id: '50% off' });
					assertAuthored(root);
					assert.strictEqual(root.id, '50% off');
					assert.deepStrictEqual(
						[...root],
						[
							['tag', 'a'],
							['tag', 'b'],
							['note', '100%'],
						]
					);
				});

				it(`search with a RequestTarget subclass that computes its fields, ${order}`, async function () {
					const shared = { checkPermission: true, select: authoredSelect() };
					class EmployeeQuery extends RequestTarget {
						get conditions() {
							return [{ attribute: 'id', value: 'e1' }];
						}
						get checkPermission() {
							return shared.checkPermission;
						}
						set checkPermission(value) {
							shared.checkPermission = value;
						}
						get select() {
							return shared.select;
						}
						set select(value) {
							shared.select = value;
						}
					}
					const root = new EmployeeQuery();
					for (const user of users)
						assert.deepStrictEqual(await one(getTable().search(root, { user })), expected(user));
					assert.strictEqual(shared.checkPermission, true);
					assert.deepStrictEqual(plain(shared.select), authoredSelect());
				});

				it(`search with a query object whose class defines accessors, ${order}`, async function () {
					const shared = { checkPermission: true, select: authoredSelect() };
					class AccessorQuery {
						conditions = [{ attribute: 'id', value: 'e1' }];
						get checkPermission() {
							return shared.checkPermission;
						}
						set checkPermission(value) {
							shared.checkPermission = value;
						}
						get select() {
							return shared.select;
						}
						set select(value) {
							shared.select = value;
						}
					}
					const root = new AccessorQuery();
					for (const user of users)
						assert.deepStrictEqual(await one(getTable().search(root, { user })), expected(user));
					assert.strictEqual(shared.checkPermission, true);
					assert.deepStrictEqual(plain(shared.select), authoredSelect());
				});

				it(`search armed on the query and through the context, ${order}`, async function () {
					const root = searchRoot();
					for (const user of users)
						assert.deepStrictEqual(await one(getTable().search(root, { user, authorize: true })), expected(user));
					assertAuthored(root);
				});

				it(`search armed only through the context, ${order}`, async function () {
					const root = searchRoot({ checkPermission: undefined });
					for (const user of users)
						assert.deepStrictEqual(await one(getTable().search(root, { user, authorize: true })), expected(user));
					assertAuthored(root);
				});

				it(`search with an explicit permission, armed through the context, ${order}`, async function () {
					const root = searchRoot({ checkPermission: restrictedUser.role.permission });
					for (const user of users)
						assert.deepStrictEqual(await one(getTable().search(root, { user, authorize: true })), expected(user));
					assert.strictEqual(root.checkPermission, restrictedUser.role.permission);
					assert.deepStrictEqual(plain(root.select), authoredSelect());
					assert.deepStrictEqual(Object.getOwnPropertySymbols(root), []);
				});

				it(`direct instance search, ${order}`, async function () {
					const root = searchRoot();
					for (const user of users) {
						const resource = new (getTable())(null, { user, transaction: undefined });
						assert.deepStrictEqual(await one(resource.search(root)), expected(user));
					}
					assertAuthored(root);
				});
			}

			it('a target armed through a context is gated again on its next dispatch with that context', async function () {
				let gates = 0;
				class Counting extends getTable() {
					allowRead(user, target, context) {
						gates++;
						return super.allowRead(user, target, context);
					}
				}
				const root = { id: 'e1', select: authoredSelect() };
				const context = { user: restrictedUser, authorize: true };
				for (let dispatch = 0; dispatch < 2; dispatch++)
					assert.deepStrictEqual(plain(await Counting.get(root, context)), expected(restrictedUser));
				assert.strictEqual(gates, 2);
				assertAuthored(root);
			});

			for (const [shape, Base] of [
				['class', class {}],
				['RequestTarget subclass', RequestTarget],
			]) {
				it(`reads private-field accessors on a query ${shape}`, async function () {
					class PrivateQuery extends Base {
						#conditions = [{ attribute: 'id', value: 'e1' }];
						#select = authoredSelect();
						get conditions() {
							return this.#conditions;
						}
						get select() {
							return this.#select;
						}
						get checkPermission() {
							return true;
						}
						get unused() {
							throw new Error('unused getters must stay unevaluated');
						}
					}
					const root = new PrivateQuery();
					for (const user of [broadUser, restrictedUser, broadUser])
						assert.deepStrictEqual(await one(getTable().search(root, { user })), expected(user));
					assert.strictEqual(root.checkPermission, true);
					assert.deepStrictEqual(plain(root.select), authoredSelect());
					assert.deepStrictEqual(root.conditions, [{ attribute: 'id', value: 'e1' }]);
				});
			}

			it('normalizes iterable conditions on a frozen class copy', async function () {
				class FrozenQuery {
					id = 'e1';
					conditions = new Set([{ attribute: 'id', value: 'e1' }]);
					select = authoredSelect();
					checkPermission = true;
				}
				const root = Object.freeze(new FrozenQuery());
				for (const user of [restrictedUser, broadUser])
					assert.deepStrictEqual(await one(getTable().search(root, { user })), expected(user));
				assert.strictEqual(root.checkPermission, true);
				assert.deepStrictEqual(plain(root.select), authoredSelect());
				assert.deepStrictEqual([...root.conditions], [{ attribute: 'id', value: 'e1' }]);
			});

			it('reauthorizes a forwarded plain dispatch copy', async function () {
				const Store = getTable();
				class Forwarding extends Store {
					get(target) {
						target.checkPermission = true;
						return Store.get(target, this.getContext());
					}
				}
				const root = { id: 'e1', select: authoredSelect(), checkPermission: true };
				for (const user of [restrictedUser, broadUser, restrictedUser])
					assert.deepStrictEqual(plain(await Forwarding.get(root, { user })), expected(user));
				assertAuthored(root);
			});

			for (const foreignRealm of [false, true]) {
				it(`applies method-assigned restrictions on the copy (${foreignRealm ? 'foreign' : 'current'} realm)`, async function () {
					class Query {
						[Symbol.for('harper.cloneQuery')]() {
							return new Query();
						}
						conditions = [];
						select = ['id'];
						checkPermission = true;
						restrict() {
							this.conditions = [{ attribute: 'id', value: 'e1' }];
						}
					}
					const root = foreignRealm ? runInNewContext(`new (${Query.toString()})()`) : new Query();
					class Gated extends getTable() {
						allowRead(user, target, context) {
							target.restrict();
							return super.allowRead(user, target, context);
						}
					}
					assert.deepStrictEqual(await rows(Gated.search(root, { user: broadUser })), [{ id: 'e1' }]);
					assert.deepStrictEqual(plain(root.conditions), []);
				});
			}

			for (const helper of ['bound', 'arrow']) {
				it(`isolates ${helper} restriction writers with an explicit clone hook`, async function () {
					class Query {
						#recordId = 'e1';
						conditions = [];
						select = ['id'];
						checkPermission = true;
						constructor() {
							this.restrict = helper === 'bound' ? this.restrict.bind(this) : () => this.applyRestriction();
						}
						[Symbol.for('harper.cloneQuery')]() {
							return new Query();
						}
						restrict() {
							this.applyRestriction();
						}
						applyRestriction() {
							this.conditions = [{ attribute: 'id', value: this.#recordId }];
						}
					}
					const receivers = new Set();
					class Gated extends getTable() {
						allowRead(user, target, context) {
							assert.ok(!receivers.has(target));
							receivers.add(target);
							target.restrict();
							return super.allowRead(user, target, context);
						}
					}
					const root = new Query();
					for (const user of [broadUser, restrictedUser, broadUser]) {
						assert.deepStrictEqual(await rows(Gated.search(root, { user })), [{ id: 'e1' }]);
						assert.deepStrictEqual(root.conditions, []);
					}
				});
			}

			it('preserves private accessor storage when a cloned helper writes conditions', async function () {
				class Query {
					#conditions = [];
					select = ['id'];
					checkPermission = true;
					get conditions() {
						return this.#conditions;
					}
					set conditions(value) {
						this.#conditions = value;
					}
					restrict = () => {
						this.#conditions = [{ attribute: 'id', value: 'e1' }];
					};
					[CLONE_QUERY]() {
						return new Query();
					}
				}
				class Gated extends getTable() {
					allowRead(user, target, context) {
						target.restrict();
						return super.allowRead(user, target, context);
					}
				}
				const root = new Query();
				assert.deepStrictEqual(await rows(Gated.search(root, { user: broadUser })), [{ id: 'e1' }]);
				assert.deepStrictEqual(root.conditions, []);
			});

			it('rejects invalid factories before an admission hook can execute', async function () {
				let admissions = 0;
				class Gated extends getTable() {
					allowRead(...args) {
						admissions++;
						return super.allowRead(...args);
					}
				}
				class Query {
					conditions = [];
					checkPermission = true;
					[CLONE_QUERY]() {
						return this;
					}
				}
				const cached = new Query();
				const root = new Query();
				for (const result of [root, {}, undefined, 1, Object.preventExtensions(new Query())]) {
					root[CLONE_QUERY] = () => result;
					await assert.rejects(async () => rows(Gated.search(root, { user: broadUser })), { statusCode: 500 });
				}
				root[CLONE_QUERY] = () => cached;
				copyQueryTarget(root);
				await assert.rejects(async () => rows(Gated.search(root, { user: broadUser })), { statusCode: 500 });
				root[CLONE_QUERY] = () => {
					throw new Error('application factory fault');
				};
				await assert.rejects(async () => rows(Gated.search(root, { user: broadUser })), /CLONE_QUERY failed/);
				assert.strictEqual(admissions, 0);
			});

			it('observes rejected async factory results without executing admission', async function () {
				const unhandled = [];
				const observe = (error) => unhandled.push(error);
				process.on('unhandledRejection', observe);
				try {
					const root = {
						checkPermission: true,
						[CLONE_QUERY]: async () => {
							throw new Error('async factory');
						},
					};
					await assert.rejects(async () => rows(getTable().search(root, { user: broadUser })), /synchronously/);
					await new Promise((resolve) => setImmediate(resolve));
					assert.deepStrictEqual(unhandled, []);
				} finally {
					process.off('unhandledRejection', observe);
				}
			});

			it('requires factories for own, inherited and accessor-returned helpers', async function () {
				const calls = [];
				class Gated extends getTable() {
					allowRead(user, target, context) {
						target.restrict();
						return super.allowRead(user, target, context);
					}
				}
				for (const root of [
					{ restrict: () => calls.push('own') },
					Object.create({
						restrict() {
							calls.push('inherited');
						},
					}),
					{
						get restrict() {
							return () => calls.push('accessor');
						},
					},
					runInNewContext('new (class Query { restrict() {} })()'),
					Object.create(Object.assign(Object.create(null), { restrict: () => calls.push('null-prototype') })),
				]) {
					Object.assign(root, { conditions: [], select: ['id'], checkPermission: true });
					await assert.rejects(async () => rows(Gated.search(root, { user: broadUser })));
				}
				assert.deepStrictEqual(calls, []);
			});

			it('keeps a hook unused for a transport-owned root', async function () {
				const root = markDispatchTarget(new RequestTarget('/e1'));
				root.checkPermission = true;
				root[CLONE_QUERY] = () => {
					throw new Error('must not clone a transport root');
				};
				assert.deepStrictEqual(plain(await getTable().get(root, { user: broadUser })), {
					id: 'e1',
					name: 'Ada',
					departmentId: 'd1',
				});
			});

			it('isolates restrictions added by query delete hooks', async function () {
				const tableName = `ReuseDelete${mode.replaceAll(/[^a-z]/gi, '')}`;
				const Base = table({ database, table: tableName, attributes: [{ name: 'id', isPrimaryKey: true }] });
				class Store extends Base {
					static loadAsInstance = getTable().loadAsInstance;
					allowDelete(user, target) {
						target.conditions.push({ attribute: 'id', value: user.recordId });
						return true;
					}
				}
				await Store.put('a', { id: 'a' });
				await Store.put('b', { id: 'b' });
				const target = { conditions: [], checkPermission: true };
				for (const recordId of ['a', 'b']) {
					await Store.delete(target, { user: { recordId } });
					assert.deepStrictEqual(target.conditions, []);
					assert.strictEqual(await Store.get(recordId), null);
				}
			});

			it('preserves accessor-backed bounds on a cloned query delete', async function () {
				const tableName = `CloneDelete${mode.replaceAll(/[^a-z]/gi, '')}`;
				const Base = table({ database, table: tableName, attributes: [{ name: 'id', isPrimaryKey: true }] });
				class Store extends Base {
					static loadAsInstance = getTable().loadAsInstance;
				}
				const user = {
					role: { permission: { [database]: { tables: { [tableName]: { read: true, delete: true } } } } },
				};
				await Store.put('a', { id: 'a' });
				await Store.put('b', { id: 'b' });
				class Query {
					#limit = 1;
					#operator = 'or';
					conditions = [
						{ attribute: 'id', value: 'a' },
						{ attribute: 'id', value: 'b' },
					];
					checkPermission = true;
					get limit() {
						return this.#limit;
					}
					set limit(value) {
						this.#limit = value;
					}
					get operator() {
						return this.#operator;
					}
					set operator(value) {
						this.#operator = value;
					}
					[CLONE_QUERY]() {
						const copy = new Query();
						copy.#limit = undefined;
						copy.#operator = 'and';
						return copy;
					}
				}
				const root = new Query();
				await Store.delete(root, { user });
				assert.strictEqual((await rows(Store.search({ conditions: [] }))).length, 1);
				assert.strictEqual(root.limit, 1);
				assert.strictEqual(root.operator, 'or');
			});

			it('restores URL state and record identity on a cloned RequestTarget', async function () {
				class Query extends RequestTarget {
					[CLONE_QUERY]() {
						return new Query('/other?bad=1');
					}
				}
				const root = new Query('/e1?limit=1');
				root.checkPermission = true;
				const copy = copyQueryTarget(root);
				assert.strictEqual(copy.id, 'e1');
				assert.strictEqual(copy.get('limit'), '1');
				assert.strictEqual(copy.has('bad'), false);
				assert.strictEqual(copy.toString(), root.toString());
				assert.deepStrictEqual(plain(await getTable().get(root, { user: broadUser })), {
					id: 'e1',
					name: 'Ada',
					departmentId: 'd1',
				});
			});

			it('preserves callbacks and an admitted projection when a factory supplies wider defaults', async function () {
				class Query {
					conditions = [{ attribute: 'id', value: 'e1' }];
					select = authoredSelect();
					checkPermission = true;
					rowFilter = () => true;
					[CLONE_QUERY]() {
						const copy = new Query();
						copy.rowFilter = this.rowFilter;
						return copy;
					}
				}
				const root = new Query();
				root.rowFilter = (record) => record.id === 'e1';
				assert.strictEqual(new (getTable())(null, { user: restrictedUser }).allowRead(restrictedUser, root, {}), true);
				const copy = copyQueryTarget(root);
				assert.strictEqual(copy.rowFilter, root.rowFilter);
				assert.deepStrictEqual(await one(getTable().search(root, { user: broadUser })), expected(restrictedUser));
			});

			it('refuses a changed getter-only query bound instead of shadowing it', async function () {
				class Query {
					#limit = 1;
					conditions = [];
					checkPermission = true;
					get limit() {
						return this.#limit;
					}
					[CLONE_QUERY]() {
						const copy = new Query();
						copy.#limit = undefined;
						return copy;
					}
				}
				await assert.rejects(
					async () => rows(getTable().search(new Query(), { user: broadUser })),
					/preserve readonly query control limit/
				);
			});

			it('keeps append restrictions out of a reusable RequestTarget template', async function () {
				class Gated extends getTable() {
					allowRead(user, target, context) {
						target.append('id', 'e1');
						return super.allowRead(user, target, context);
					}
				}
				const root = new RequestTarget('/');
				root.conditions = [{ attribute: 'name', value: 'Ada' }];
				root.select = ['id'];
				root.checkPermission = true;
				const before = plain(root.conditions);
				for (const user of [broadUser, restrictedUser, broadUser]) {
					assert.deepStrictEqual(await rows(Gated.search(root, { user })), [{ id: 'e1' }]);
					assert.deepStrictEqual(plain(root.conditions), before);
				}
			});

			it('keeps push restrictions out of a factory template', async function () {
				class Query {
					conditions = [];
					select = ['id'];
					checkPermission = true;
					restrict = () => this.conditions.push({ attribute: 'id', value: 'e1' });
					[CLONE_QUERY]() {
						return new Query();
					}
				}
				class Gated extends getTable() {
					allowRead(user, target, context) {
						target.restrict();
						return super.allowRead(user, target, context);
					}
				}
				const root = new Query();
				for (const user of [broadUser, restrictedUser, broadUser]) {
					assert.deepStrictEqual(await rows(Gated.search(root, { user })), [{ id: 'e1' }]);
					assert.deepStrictEqual(root.conditions, []);
				}
			});

			it('keeps computed factory controls live without reading unrelated getters', async function () {
				class Query {
					#ids;
					constructor(ids = ['50% off']) {
						this.#ids = ids;
					}
					select = ['id'];
					checkPermission = true;
					get conditions() {
						return this.#ids.map((value) => ({ attribute: 'id', value }));
					}
					get unused() {
						throw new Error('must not read an unrelated getter');
					}
					restrict = () => {
						this.#ids = ['e1'];
					};
					[CLONE_QUERY]() {
						return new Query([...this.#ids]);
					}
				}
				class Gated extends getTable() {
					allowRead(user, target, context) {
						target.restrict();
						return super.allowRead(user, target, context);
					}
				}
				for (const user of [broadUser, restrictedUser])
					assert.deepStrictEqual(await rows(Gated.search(new Query(), { user })), [{ id: 'e1' }]);
			});

			it('replays setter-backed factory conditions on a relationship table', async function () {
				class Query {
					#conditions = (function* () {
						yield { attribute: 'id', value: 'e1' };
					})();
					select = authoredSelect();
					checkPermission = true;
					get conditions() {
						return this.#conditions;
					}
					set conditions(value) {
						this.#conditions = value;
					}
					[CLONE_QUERY]() {
						return new Query();
					}
				}
				const root = new Query();
				for (const user of [broadUser, restrictedUser, broadUser])
					assert.deepStrictEqual(await one(getTable().search(root, { user })), expected(user));
			});

			for (const property of ['checkPermission', 'select']) {
				it(`rejects a readonly factory ${property} before admission`, async function () {
					let admissions = 0;
					class Query {
						conditions = [{ attribute: 'id', value: 'e1' }];
						constructor() {
							this.checkPermission = true;
							this.select = ['id'];
							Object.defineProperty(this, property, { get: () => (property === 'select' ? ['id'] : true) });
						}
						[CLONE_QUERY]() {
							return new Query();
						}
					}
					class Gated extends getTable() {
						allowRead(...args) {
							admissions++;
							return super.allowRead(...args);
						}
					}
					await assert.rejects(async () => rows(Gated.search(new Query(), { user: broadUser })), { statusCode: 500 });
					assert.strictEqual(admissions, 0);
				});
			}

			it('accepts VM-realm array queries and named selectors', async function () {
				const root = runInNewContext(
					`Object.assign([{ attribute: 'id', value: 'e1' }], { select: ['id'], checkPermission: true })`
				);
				assert.deepStrictEqual(await rows(getTable().search(root, { user: broadUser })), [{ id: 'e1' }]);
				const selection = runInNewContext(`Object.assign(['id', 'label', 'secret'], { name: 'department' })`);
				const query = searchRoot({ select: ['id', 'name', selection] });
				assert.deepStrictEqual(await one(getTable().search(query, { user: restrictedUser })), expected(restrictedUser));
			});

			it('rejects a factory that substitutes a fake array shell', function () {
				const root = [{ attribute: 'id', value: 'e1' }];
				root[CLONE_QUERY] = () => Object.create(Object.getPrototypeOf(root));
				assert.throws(() => copyQueryTarget(root), { statusCode: 500 });
			});

			for (const afterCondition of [false, true]) {
				it(`observes a rejected body when root replay throws (afterCondition=${afterCondition})`, async function () {
					const bodyError = new Error('early replay body failure');
					const iteratorError = new Error('early replay iterator failure');
					let rejectBody;
					const body = new Promise((_resolve, reject) => {
						rejectBody = reject;
					});
					const root = {
						*[Symbol.iterator]() {
							if (afterCondition) yield { attribute: 'id', value: 'e1' };
							throw iteratorError;
						},
					};
					const unhandled = [];
					const observe = (error) => {
						if (error === bodyError) unhandled.push(error);
					};
					process.on('unhandledRejection', observe);
					try {
						await assert.rejects(
							async () => getTable().put(root, body, { user: broadUser }),
							(error) => error === iteratorError
						);
						rejectBody(bodyError);
						await new Promise((resolve) => setImmediate(resolve));
						assert.deepStrictEqual(unhandled, []);
					} finally {
						body.catch(() => {});
						process.off('unhandledRejection', observe);
					}
				});
			}

			it('keeps a factory filter bound to the fresh query state', async function () {
				class Query {
					conditions = [];
					select = ['id'];
					checkPermission = true;
					owner = 'unrestricted';
					rowFilter = (record) => this.owner !== 'restricted' || record.id === 'e1';
					[CLONE_QUERY]() {
						return new Query();
					}
				}
				class Gated extends getTable() {
					allowRead(user, target, context) {
						target.owner = 'restricted';
						return super.allowRead(user, target, context);
					}
				}
				const root = new Query();
				assert.deepStrictEqual(await rows(Gated.search(root, { user: broadUser })), [{ id: 'e1' }]);
				assert.strictEqual(root.owner, 'unrestricted');
			});

			it('requires a factory for class callbacks that can capture query state', async function () {
				class Query {
					conditions = [];
					select = ['id'];
					checkPermission = true;
					owner = 'unrestricted';
					rowFilter = (record) => this.owner !== 'restricted' || record.id === 'e1';
				}
				class Gated extends getTable() {
					allowRead(user, target, context) {
						target.owner = 'restricted';
						return super.allowRead(user, target, context);
					}
				}
				await assert.rejects(async () => rows(Gated.search(new Query(), { user: broadUser })), { statusCode: 500 });
			});

			for (const [shape, create] of [
				[
					'generator',
					() =>
						(function* () {
							yield { attribute: 'id', value: 'e1' };
						})(),
				],
				['array iterator', () => [{ attribute: 'id', value: 'e1' }][Symbol.iterator]()],
				['Map', () => new Map([['id', 'e1']])],
				['Set', () => new Set([{ attribute: 'id', value: 'e1' }])],
			]) {
				it(`reuses a native ${shape} as an armed query root`, async function () {
					const root = create();
					root.select = ['id'];
					root.checkPermission = true;
					for (const user of [broadUser, restrictedUser])
						assert.deepStrictEqual(await rows(getTable().search(root, { user })), [{ id: 'e1' }]);
				});
			}

			it('retains fresh functions inside public helper state', async function () {
				class Query {
					#ids = [];
					hooks = { restrict: (id) => this.#ids.push(id) };
					select = ['id'];
					checkPermission = true;
					get conditions() {
						return this.#ids.map((value) => ({ attribute: 'id', value }));
					}
					[CLONE_QUERY]() {
						return new Query();
					}
				}
				class Gated extends getTable() {
					allowRead(user, target, context) {
						target.hooks.restrict('e1');
						return super.allowRead(user, target, context);
					}
				}
				const root = new Query();
				assert.deepStrictEqual(await rows(Gated.search(root, { user: broadUser })), [{ id: 'e1' }]);
				assert.deepStrictEqual(root.conditions, []);
			});

			for (const declared of [true, false]) {
				it(`keeps lazy application state independent (declared=${declared})`, async function () {
					class Query {
						scope = null;
						conditions = [];
						select = ['id'];
						checkPermission = true;
						constructor() {
							if (!declared) delete this.scope;
						}
						[CLONE_QUERY]() {
							return new Query();
						}
					}
					class Gated extends getTable() {
						allowRead(user, target, context) {
							target.scope ??= { id: 'e1' };
							target.conditions.push({ attribute: 'id', value: target.scope.id });
							return super.allowRead(user, target, context);
						}
					}
					const root = new Query();
					root.scope = { id: '50% off' };
					assert.deepStrictEqual(await rows(Gated.search(root, { user: broadUser })), [{ id: 'e1' }]);
					assert.deepStrictEqual(root.scope, { id: '50% off' });
				});
			}

			it('preserves factory sort controls instead of constructor defaults', async function () {
				const tableName = `FactorySort${mode.replaceAll(/[^a-z]/gi, '')}`;
				const Base = table({
					database,
					table: tableName,
					attributes: [
						{ name: 'id', isPrimaryKey: true },
						{ name: 'rank', type: 'Int', indexed: true },
					],
				});
				class Store extends Base {
					static loadAsInstance = getTable().loadAsInstance;
				}
				for (const [id, rank] of [
					['a', 1],
					['b', 1],
					['c', 2],
				])
					await Store.put(id, { id, rank });
				class Sort {
					constructor(attribute = 'id', descending = true) {
						this.attribute = attribute;
						this.descending = descending;
						this.next = null;
					}
					[CLONE_QUERY]() {
						return new Sort();
					}
				}
				const sort = new Sort('rank', false);
				sort.next = new Sort('id', true);
				const user = { role: { permission: { [database]: { tables: { [tableName]: { read: true } } } } } };
				assert.deepStrictEqual(
					await rows(Store.search({ conditions: [], select: ['id'], sort, checkPermission: true }, { user })),
					[{ id: 'b' }, { id: 'a' }, { id: 'c' }]
				);
				assert.strictEqual(sort.attribute, 'rank');
				assert.strictEqual(sort.descending, false);
			});

			it('keeps fresh per-instance diagnostic state without comparing it to the template', function () {
				class Query {
					startedAt = new Date(2);
					[CLONE_QUERY]() {
						return new Query();
					}
				}
				const root = new Query();
				root.startedAt = new Date(1);
				const copy = copyQueryTarget(root);
				assert.notStrictEqual(copy.startedAt, root.startedAt);
				assert.strictEqual(copy.startedAt.getTime(), 2);
				assert.strictEqual(root.startedAt.getTime(), 1);
			});

			it('keeps helper-selected shorter projections live with private selection storage', async function () {
				for (const privateStorage of [false, true]) {
					class Query {
						#select = Object.assign(['id', 'name'], { asArray: true });
						conditions = [{ attribute: 'id', value: 'e1' }];
						checkPermission = true;
						constructor() {
							if (!privateStorage)
								Object.defineProperty(this, 'select', { value: this.#select, writable: true, configurable: true });
						}
						get select() {
							return this.#select;
						}
						set select(value) {
							this.#select = value;
						}
						restrict = () => {
							if (privateStorage) this.#select = ['id'];
							else this.select = ['id'];
						};
						[CLONE_QUERY]() {
							return new Query();
						}
					}
					class Gated extends getTable() {
						allowRead(user, target, context) {
							target.restrict();
							return super.allowRead(user, target, context);
						}
					}
					const root = new Query();
					assert.deepStrictEqual(await rows(Gated.search(root, { user: broadUser })), [{ id: 'e1' }]);
					assert.deepStrictEqual(root.select, Object.assign(['id', 'name'], { asArray: true }));
				}
			});

			it('supports a faithful own non-configurable selection accessor', async function () {
				class Query {
					#select = ['id'];
					conditions = [{ attribute: 'id', value: 'e1' }];
					checkPermission = true;
					constructor() {
						Object.defineProperty(this, 'select', {
							get: () => this.#select,
							set: (value) => {
								this.#select = value;
							},
						});
					}
					[CLONE_QUERY]() {
						return new Query();
					}
				}
				assert.deepStrictEqual(await rows(getTable().search(new Query(), { user: broadUser })), [{ id: 'e1' }]);
			});

			it('uses the receiving authority instead of a private selector permission', function () {
				class Selector {
					#permission = broadUser.role.permission;
					name = 'department';
					select = ['id', 'label', 'secret'];
					get checkPermission() {
						return this.#permission;
					}
					set checkPermission(value) {
						this.#permission = value;
					}
					[CLONE_QUERY]() {
						return new Selector();
					}
				}
				const source = new Selector();
				const admitted = getTable()._authorizeRelatedSelection(source, restrictedUser, false, { user: restrictedUser });
				assert.deepStrictEqual(admitted.select, ['id', 'label']);
				assert.strictEqual(admitted.checkPermission, undefined);
				assert.strictEqual(source.checkPermission, broadUser.role.permission);
				assert.deepStrictEqual(source.select, ['id', 'label', 'secret']);
			});

			for (const shape of ['object', 'array', 'symbol', 'target']) {
				it(`keeps fresh public ${shape} helper state across interleaved admissions`, async function () {
					const scopeKey = Symbol('application scope');
					let entered, release;
					const started = new Promise((resolve) => {
						entered = resolve;
					});
					const held = new Promise((resolve) => {
						release = resolve;
					});
					class Query {
						scope = shape === 'array' ? [null] : { id: null };
						[scopeKey] = { id: null };
						target = { id: null };
						select = ['id'];
						checkPermission = true;
						get conditions() {
							const scope = shape === 'symbol' ? this[scopeKey] : shape === 'target' ? this.target : this.scope;
							const id = shape === 'array' ? scope[0] : scope.id;
							return id === null ? [] : [{ attribute: 'id', value: id }];
						}
						restrict = (id) => {
							if (shape === 'symbol') this[scopeKey].id = id;
							else if (shape === 'target') this.target.id = id;
							else if (shape === 'array') this.scope[0] = id;
							else this.scope.id = id;
						};
						[CLONE_QUERY]() {
							return new Query();
						}
					}
					class Gated extends getTable() {
						async allowRead(user, target, context) {
							target.restrict(user === broadUser ? 'e1' : '50% off');
							if (user === broadUser) {
								entered();
								await held;
							}
							return super.allowRead(user, target, context);
						}
					}
					const root = new Query();
					const first = rows(Gated.search(root, { user: broadUser }));
					await started;
					try {
						assert.deepStrictEqual(await rows(Gated.search(root, { user: restrictedUser })), [{ id: '50% off' }]);
					} finally {
						release();
					}
					assert.deepStrictEqual(await first, [{ id: 'e1' }]);
					assert.deepStrictEqual(
						shape === 'symbol' ? root[scopeKey] : shape === 'target' ? root.target : root.scope,
						shape === 'array' ? [null] : { id: null }
					);
				});
			}

			it('copies nested predicate bounds and paths without custom array allocation', function () {
				class Inputs extends Array {
					static get [Symbol.species]() {
						throw new Error('species called');
					}
					slice() {
						throw new Error('slice called');
					}
				}
				const bound = new Inputs(1, 3);
				const path = new Inputs('department', 'id');
				const tuple = new Inputs('id', bound, 'between');
				const nested = new Inputs(tuple, { attribute: path, value: bound });
				nested.length = 4;
				const chained = new Inputs({ value: bound, comparator: 'le' });
				const root = new Inputs({ conditions: nested, chainedConditions: chained });
				const copy = copyQueryConditions(root);
				const conditions = copy[0].conditions;
				assert.ok(copy[0].chainedConditions !== chained, 'admission owns the chained condition container');
				assert.ok(copy[0].chainedConditions[0] !== chained[0], 'admission owns the chained condition entry');
				assert.ok(copy[0].chainedConditions[0].value !== bound, 'admission owns the chained bound');
				assert.strictEqual(Object.getPrototypeOf(copy), Array.prototype);
				assert.strictEqual(Object.getPrototypeOf(conditions), Array.prototype);
				assert.strictEqual(conditions.length, 4);
				assert.strictEqual(2 in conditions, false);
				assert.strictEqual(3 in conditions, false);
				assert.notStrictEqual(conditions[0], tuple);
				assert.notStrictEqual(conditions[0][1], bound);
				assert.notStrictEqual(conditions[1].attribute, path);
				assert.notStrictEqual(conditions[1].value, bound);
				assert.deepStrictEqual(conditions[0][1], [1, 3]);
				assert.deepStrictEqual(conditions[1].attribute, ['department', 'id']);
				conditions[0][1][0] = 2;
				assert.strictEqual(bound[0], 1);
			});

			it('copies named factory arrays without invoking their species constructor', function () {
				class Selector extends Array {
					name = 'department';
					static get [Symbol.species]() {
						throw new Error('selector species called');
					}
					[CLONE_QUERY]() {
						return new Selector();
					}
				}
				const source = new Selector('id', 'label');
				const copy = copyQueryTarget(source, 'selector');
				assert.strictEqual(Object.getPrototypeOf(copy), Selector.prototype);
				assert.notStrictEqual(copy, source);
				assert.deepStrictEqual([...copy], ['id', 'label']);
				assert.strictEqual(copy.name, 'department');
			});

			it('owns condition containers without invoking caller allocation hooks', async function () {
				const shared = [];
				class Conditions extends Array {
					static get [Symbol.species]() {
						return function () {
							return shared;
						};
					}
				}
				let entered, release;
				const started = new Promise((resolve) => {
					entered = resolve;
				});
				const held = new Promise((resolve) => {
					release = resolve;
				});
				class Gated extends getTable() {
					async allowRead(user, target, context) {
						target.conditions[0].value = user === broadUser ? 'e1' : '50% off';
						if (user === broadUser) {
							entered();
							await held;
						}
						return super.allowRead(user, target, context);
					}
				}
				const root = {
					conditions: new Conditions({ attribute: 'id', value: null }),
					select: ['id'],
					checkPermission: true,
				};
				const first = rows(Gated.search(root, { user: broadUser }));
				await started;
				try {
					assert.deepStrictEqual(await rows(Gated.search(root, { user: restrictedUser })), [{ id: '50% off' }]);
				} finally {
					release();
				}
				assert.deepStrictEqual(await first, [{ id: 'e1' }]);
				assert.strictEqual(root.conditions[0].value, null);
				assert.deepStrictEqual(shared, []);
			});

			it('isolates condition-entry rewrites across interleaved admissions', async function () {
				let entered, release;
				const started = new Promise((resolve) => {
					entered = resolve;
				});
				const held = new Promise((resolve) => {
					release = resolve;
				});
				class Gated extends getTable() {
					async allowRead(user, target, context) {
						target.conditions[0].value = user === broadUser ? 'e1' : '50% off';
						if (user === broadUser) {
							entered();
							await held;
						}
						return super.allowRead(user, target, context);
					}
				}
				const root = { conditions: [{ attribute: 'id', value: null }], select: ['id'], checkPermission: true };
				const first = rows(Gated.search(root, { user: broadUser }));
				await started;
				try {
					assert.deepStrictEqual(await rows(Gated.search(root, { user: restrictedUser })), [{ id: '50% off' }]);
				} finally {
					release();
				}
				assert.deepStrictEqual(await first, [{ id: 'e1' }]);
				assert.strictEqual(root.conditions[0].value, null);
			});

			it('isolates selection containers and sort chains during admission', async function () {
				class Gated extends getTable() {
					allowRead(user, target, context) {
						target.select.push('departmentId');
						target.select[2].select.splice(2, 1);
						target.sort.next.descending = true;
						return super.allowRead(user, target, context);
					}
				}
				const root = searchRoot({ sort: { attribute: 'id', next: { attribute: 'name' } } });
				for (const user of [broadUser, restrictedUser]) {
					const record = await one(Gated.search(root, { user }));
					assert.strictEqual(record.departmentId, 'd1');
					assert.strictEqual(record.department.secret, undefined);
					assertAuthored(root);
					assert.strictEqual(root.sort.next.descending, undefined);
				}
			});

			it('preserves equivalent controls assigned by VM-realm setters', async function () {
				const root = runInNewContext(`new (class Query {
					#conditions = [];
					select = ['id']; checkPermission = true;
					get conditions() { return this.#conditions; }
					set conditions(value) { this.#conditions = [...value]; }
					restrict = () => this.#conditions.push({ attribute: 'id', value: 'e1' });
					[Symbol.for('harper.cloneQuery')]() { return new Query(); }
				})()`);
				class Gated extends getTable() {
					allowRead(user, target, context) {
						target.restrict();
						return super.allowRead(user, target, context);
					}
				}
				assert.deepStrictEqual(await rows(Gated.search(root, { user: broadUser })), [{ id: 'e1' }]);
				assert.deepStrictEqual(plain(root.conditions), []);
			});

			it('skips replay only for the built-in URLSearchParams iterator', function () {
				const native = new RequestTarget('/');
				assert.strictEqual(copyQueryConditions(native), native);
				class Custom extends RequestTarget {
					*[Symbol.iterator]() {
						yield { attribute: 'id', value: 'e1' };
					}
				}
				const custom = new Custom('/');
				const conditions = copyQueryConditions(custom);
				assert.notStrictEqual(conditions, custom);
				assert.deepStrictEqual([...conditions], [{ attribute: 'id', value: 'e1' }]);
			});

			it('keeps factory iterable predicates bound to their fresh query receiver', async function () {
				class Query {
					owner;
					conditions = (function* (query) {
						if (query.owner) yield { attribute: 'id', value: query.owner };
					})(this);
					select = ['id'];
					checkPermission = true;
					restrict = () => {
						this.owner = 'e1';
					};
					[CLONE_QUERY]() {
						return new Query();
					}
				}
				class Gated extends getTable() {
					allowRead(user, target, context) {
						target.restrict();
						return super.allowRead(user, target, context);
					}
				}
				const root = new Query();
				for (const user of [broadUser, restrictedUser])
					assert.deepStrictEqual(await rows(Gated.search(root, { user })), [{ id: 'e1' }]);
				assert.strictEqual(root.owner, undefined);
			});

			it('preserves a replaced default iterable through an explicit factory', async function () {
				class Query {
					conditions = (function* () {})();
					select = ['id'];
					checkPermission = true;
					[CLONE_QUERY]() {
						const copy = new Query();
						copy.conditions = this.conditions;
						return copy;
					}
				}
				const root = new Query();
				root.conditions = (function* () {
					yield { attribute: 'id', value: 'e1' };
				})();
				for (const query of [root, root, copyQueryTarget(root)])
					assert.deepStrictEqual(await rows(getTable().search(query, { user: broadUser })), [{ id: 'e1' }]);
			});

			it('requires factories to reconstruct externally supplied iterable predicates', async function () {
				class Query {
					conditions = [];
					select = ['id'];
					checkPermission = true;
					[CLONE_QUERY]() {
						return new Query();
					}
				}
				const root = new Query();
				root.conditions = (function* () {
					yield { attribute: 'id', value: 'e1' };
				})();
				await assert.rejects(async () => rows(getTable().search(root, { user: broadUser })), { statusCode: 500 });
			});

			it('requires a clone hook for an unbound private helper before admission', async function () {
				class Query {
					#owner = 'application';
					conditions = [];
					select = ['id'];
					checkPermission = true;
					owner() {
						return this.#owner;
					}
				}
				class Gated extends getTable() {
					allowRead(user, target, context) {
						target.owner();
						return super.allowRead(user, target, context);
					}
				}
				const root = new Query();
				await assert.rejects(async () => rows(Gated.search(root, { user: broadUser })), { statusCode: 500 });
				assert.deepStrictEqual(root.conditions, []);
			});

			for (const Base of [class {}, RequestTarget]) {
				it(`preserves explicitly bound private query helpers on ${Base === RequestTarget ? 'RequestTarget subclasses' : 'classes'}`, async function () {
					class Query extends Base {
						[Symbol.for('harper.cloneQuery')]() {
							return new Query(this.#owner);
						}
						#owner;
						constructor(owner = 'application') {
							super();
							this.#owner = owner;
							for (const name of ['owner', 'ownOwner', 'asyncOwner', 'owners']) this[name] = this[name].bind(this);
						}
						conditions = [{ attribute: 'id', value: 'e1' }];
						select = authoredSelect();
						checkPermission = true;
						ownOwner = function () {
							return this.#owner;
						};
						owner() {
							return this.#owner;
						}
						async asyncOwner() {
							return this.#owner;
						}
						get accessorOwner() {
							return this.owner;
						}
						*owners() {
							yield this.#owner;
						}
					}
					class Gated extends getTable() {
						async allowRead(user, target, context) {
							assert.strictEqual(target.owner(), 'application');
							assert.strictEqual(target.constructor, Query);
							assert.strictEqual(target.owner, target.owner);
							assert.strictEqual(target.owner.name, 'bound owner');
							assert.strictEqual(target.owner.call(new Query('alternate')), 'application');
							assert.strictEqual(target.asyncOwner.constructor.name, 'AsyncFunction');
							assert.strictEqual(target.accessorOwner(), 'application');
							assert.strictEqual(target.owners.constructor.name, 'GeneratorFunction');
							assert.deepStrictEqual([...target.owners()], ['application']);
							const alternate = copyQueryTarget(new Query('alternate'));
							assert.notStrictEqual(target.owner, alternate.owner);
							assert.strictEqual(alternate.owner(), 'alternate');
							assert.strictEqual(target.ownOwner(), 'application');
							assert.strictEqual(await target.asyncOwner(), 'application');
							return super.allowRead(user, target, context);
						}
					}
					const root = new Query();
					for (const user of [restrictedUser, broadUser, restrictedUser])
						assert.deepStrictEqual(await one(Gated.search(root, { user })), expected(user));
					assertAuthored(root);
				});
			}

			it('keeps denied enumerable relationships outside a forwarded wildcard ceiling', async function () {
				const tableName = `Ceiling${mode.replaceAll(/[^a-z]/gi, '')}`;
				const Parent = table({
					database,
					table: tableName,
					attributes: [
						{ name: 'id', isPrimaryKey: true },
						{ name: 'departmentId' },
						{
							name: 'department',
							relationship: { from: 'departmentId' },
							definition: { tableClass: Department },
							enumerable: true,
						},
					],
				});
				class Store extends Parent {
					static loadAsInstance = getTable().loadAsInstance;
				}
				await Parent.put('p1', { id: 'p1', departmentId: 'd1' });
				const denied = { role: { permission: { [database]: { tables: { [tableName]: { read: true } } } } } };
				for (const template of [broadUser, restrictedUser]) {
					const recipient = cloneDeep(template);
					recipient.role.permission[database].tables[tableName] = { read: true };
					const root = { id: 'p1', checkPermission: true };
					assert.strictEqual(new Store(null, { user: denied }).allowRead(denied, root, {}), true);
					const first = plain(await Store.get(root, { user: denied }));
					assert.deepStrictEqual(first, { id: 'p1', departmentId: 'd1' });
					assert.deepStrictEqual(
						plain(await Store.get({ ...root, checkPermission: true }, { user: recipient })),
						first
					);
				}
			});

			for (const storage of ['identity', 'metadata-copy', 'copy', 'computed', 'frozen']) {
				for (const initialSelect of [null, '*']) {
					it(`preserves enumerable-relationship ceilings through factory select setters (${initialSelect}, ${storage})`, async function () {
						const tableName = `SetterCeiling${storage}${initialSelect === null ? 'Null' : 'Star'}${mode.replaceAll(/[^a-z]/gi, '')}`;
						const Parent = table({
							database,
							table: tableName,
							attributes: [
								{ name: 'id', isPrimaryKey: true },
								{ name: 'departmentId' },
								{
									name: 'department',
									relationship: { from: 'departmentId' },
									definition: { tableClass: Department },
									enumerable: true,
								},
							],
						});
						class Store extends Parent {
							static loadAsInstance = getTable().loadAsInstance;
						}
						await Parent.put('p1', { id: 'p1', departmentId: 'd1' });
						class Query {
							#select = initialSelect;
							id = 'p1';
							checkPermission = true;
							get select() {
								return storage === 'computed' && Array.isArray(this.#select) ? [...this.#select] : this.#select;
							}
							set select(value) {
								this.#select =
									Array.isArray(value) && storage !== 'identity'
										? storage === 'metadata-copy'
											? Object.defineProperties([], Object.getOwnPropertyDescriptors(value))
											: storage === 'frozen'
												? Object.freeze([...value])
												: [...value]
										: value;
							}
							[CLONE_QUERY]() {
								return new Query();
							}
						}
						const denied = { role: { permission: { [database]: { tables: { [tableName]: { read: true } } } } } };
						const root = new Query();
						const expected = { id: 'p1', departmentId: 'd1' };
						if (storage !== 'identity' && storage !== 'metadata-copy') {
							await assert.rejects(async () => Store.get(root, { user: denied }), { statusCode: 403 });
							assert.strictEqual(root.select, initialSelect);
							return;
						}
						assert.deepStrictEqual(plain(await Store.get(root, { user: denied })), expected);
						const admitted = copyQueryTarget(root);
						assert.strictEqual(new Store(null, { user: denied }).allowRead(denied, admitted, {}), true);
						const recipient = cloneDeep(broadUser);
						recipient.role.permission[database].tables[tableName] = { read: true };
						assert.deepStrictEqual(plain(await Store.get(admitted, { user: recipient })), expected);
						assert.strictEqual(root.select, initialSelect);
					});
				}
			}

			for (const factory of [true, false]) {
				it(`clears a private property path before forwarding its admitted selection (factory=${factory})`, async function () {
					class Query {
						#property = 'department';
						id = 'e1';
						checkPermission = true;
						get property() {
							return this.#property;
						}
						set property(value) {
							this.#property = value;
						}
						[CLONE_QUERY]() {
							return new Query();
						}
					}
					const root = new Query();
					if (!factory) Object.defineProperty(root, CLONE_QUERY, { value: undefined });
					const expected = plain(
						await getTable().get({ id: 'e1', property: 'department', checkPermission: true }, { user: restrictedUser })
					);
					assert.deepStrictEqual(plain(await getTable().get(root, { user: restrictedUser })), expected);
					const admitted = copyQueryTarget(root);
					assert.strictEqual(
						new (getTable())(null, { user: restrictedUser }).allowRead(restrictedUser, admitted, {}),
						true
					);
					assert.strictEqual(admitted.property, undefined);
					assert.deepStrictEqual(plain(await getTable().get(admitted, { user: broadUser })), expected);
					assert.strictEqual(root.property, 'department');
				});
			}
			it('does not replace denied fields with defaults when reauthorizing a braced selector', async function () {
				const firstUser = cloneDeep(broadUser);
				firstUser.role.permission[database].tables.Department.attribute_permissions = [
					{ attribute_name: 'secret', read: true },
				];
				const nextUser = cloneDeep(broadUser);
				nextUser.role.permission[database].tables.Department.attribute_permissions = [
					{ attribute_name: 'id', read: true },
				];
				const root = new RequestTarget('/e1?select(department{secret})');
				root.checkPermission = true;
				assert.strictEqual(new Employee(null, { user: firstUser }).allowRead(firstUser, root, {}), true);
				const record = plain(await getTable().get(root, { user: nextUser }));
				assert.deepStrictEqual(record.department, {}, JSON.stringify(record));
			});

			it('preserves the response shape when forwarding a relationship property', async function () {
				const Store = getTable();
				class Forwarding extends Store {
					get(target) {
						return Store.get({ ...target, checkPermission: true }, this.getContext());
					}
				}
				const root = { id: 'e1', property: 'department', checkPermission: true };
				for (const user of [restrictedUser, broadUser]) {
					const department = expected(user).department;
					assert.deepStrictEqual(plain(await Forwarding.get(root, { user })), department);
				}
				assert.strictEqual(root.property, 'department');
				assert.strictEqual(root.select, undefined);
				assert.strictEqual(root.checkPermission, true);
			});

			it('preserves bound private helpers through three authorized delegation hops', async function () {
				class Query {
					[Symbol.for('harper.cloneQuery')]() {
						return new Query();
					}
					#owner = 'application';
					constructor() {
						this.owner = this.owner.bind(this);
					}
					id = 'e1';
					select = authoredSelect();
					checkPermission = true;
					owner() {
						return this.#owner;
					}
				}
				class Gated extends getTable() {
					allowRead(user, target, context) {
						assert.strictEqual(target.owner(), 'application');
						return super.allowRead(user, target, context);
					}
				}
				const forward = (Next) =>
					class extends Next {
						get(target) {
							target.checkPermission = true;
							return Next.get(target, this.getContext());
						}
					};
				const Forwarding = forward(forward(Gated));
				const root = new Query();
				const first = copyQueryTarget(root);
				const second = copyQueryTarget(first);
				const third = copyQueryTarget(second);
				assert.notStrictEqual(first.owner, second.owner);
				assert.notStrictEqual(second.owner, third.owner);
				assert.strictEqual(third.owner(), 'application');
				for (const user of [restrictedUser, broadUser, restrictedUser])
					assert.deepStrictEqual(plain(await Forwarding.get(root, { user })), expected(user));
				assertAuthored(root);
			});

			it('preserves bound private helpers on copied relationship selectors', async function () {
				let admissions = 0;
				class Related extends Department {
					allowRead(user, target, context) {
						if (target.name === 'department') {
							assert.strictEqual(target.owner(), 'selector');
							admissions++;
						}
						return super.allowRead(user, target, context);
					}
				}
				const tableName = `MethodSelection${mode.replaceAll(/[^a-z]/gi, '')}`;
				const Parent = table({
					database,
					table: tableName,
					attributes: [
						{ name: 'id', isPrimaryKey: true },
						{ name: 'departmentId', type: 'ID' },
						{
							name: 'department',
							type: 'Department',
							relationship: { from: 'departmentId' },
							definition: { tableClass: Related },
						},
					],
				});
				class Store extends Parent {
					static loadAsInstance = getTable().loadAsInstance;
				}
				await Parent.put('p1', { id: 'p1', departmentId: 'd1' });
				class Selection {
					[Symbol.for('harper.cloneQuery')]() {
						return new Selection();
					}
					#owner = 'selector';
					constructor() {
						this.owner = this.owner.bind(this);
					}
					name = 'department';
					select = ['id', 'label', 'secret'];
					owner() {
						return this.#owner;
					}
				}
				const selection = new Selection();
				const root = {
					conditions: [{ attribute: 'id', value: 'p1' }],
					select: ['id', selection],
					checkPermission: true,
				};
				for (const user of [restrictedUser, broadUser]) {
					const principal = cloneDeep(user);
					principal.role.permission[database].tables[tableName] = { read: true };
					assert.deepStrictEqual(await one(Store.search(root, { user: principal })), {
						id: 'p1',
						department: expected(user).department,
					});
				}
				assert.ok(admissions >= 2);
				assert.deepStrictEqual(selection.select, ['id', 'label', 'secret']);
				assert.strictEqual(selection.checkPermission, undefined);
			});

			it('ordinary query methods read narrowed fields from the dispatch copy', async function () {
				class Query {
					[Symbol.for('harper.cloneQuery')]() {
						return new Query();
					}
					conditions = [{ attribute: 'id', value: 'e1' }];
					select = authoredSelect();
					checkPermission = true;
					fields() {
						return this.select;
					}
					self() {
						return this;
					}
				}
				class Gated extends getTable() {
					allowRead(user, target, context) {
						const allowed = super.allowRead(user, target, context);
						assert.deepStrictEqual(plain(target.select[2].select), ['id', 'label']);
						assert.deepStrictEqual(plain(target.fields()), plain(target.select));
						assert.strictEqual(target.self(), target);
						assert.notStrictEqual(target.self(), root);
						return allowed;
					}
				}
				const root = new Query();
				assert.deepStrictEqual(await one(Gated.search(root, { user: restrictedUser })), expected(restrictedUser));
				assertAuthored(root);
			});

			it('preserves plain query callback identity during admission', async function () {
				const rowFilter = (record) => record.id === 'e1';
				class Gated extends getTable() {
					allowRead(user, target, context) {
						assert.strictEqual(target.rowFilter, rowFilter);
						return super.allowRead(user, target, context);
					}
				}
				const root = { conditions: [], select: ['id'], checkPermission: true, rowFilter };
				assert.deepStrictEqual(await rows(Gated.search(root, { user: broadUser })), [{ id: 'e1' }]);
			});

			it('keeps class query filters detached from their query receiver', async function () {
				class Query {
					[CLONE_QUERY]() {
						return new Query();
					}
					rowFilter(record) {
						assert.strictEqual(this, undefined);
						return record.id === 'e1';
					}
				}
				const root = Object.assign(new Query(), { conditions: [], select: ['id'], checkPermission: true });
				assert.strictEqual(copyQueryTarget(root).rowFilter, root.rowFilter);
				assert.deepStrictEqual(await rows(getTable().search(root, { user: broadUser })), [{ id: 'e1' }]);
			});

			it('refuses asynchronous class filters even when no rows match', async function () {
				class Query {
					[CLONE_QUERY]() {
						return new Query();
					}
					async rowFilter() {
						return true;
					}
				}
				const root = Object.assign(new Query(), {
					conditions: [{ attribute: 'id', value: 'missing' }],
					select: ['id'],
					checkPermission: true,
				});
				await assert.rejects(
					async () => rows(getTable().search(root, { user: broadUser })),
					/rowFilter must be synchronous/
				);
			});

			it('lets an explicit factory preserve application helper replacements', async function () {
				class Query {
					conditions = [{ attribute: 'id', value: 'e1' }];
					select = authoredSelect();
					checkPermission = true;
					owner() {
						return this.tag;
					}
					[CLONE_QUERY]() {
						const copy = new Query();
						if (Object.hasOwn(this, 'owner')) copy.owner = this.owner;
						return copy;
					}
				}
				class Gated extends getTable() {
					allowRead(user, target, context) {
						target.tag = 'dispatch';
						target.owner = function () {
							return this.tag;
						};
						const forwarded = copyQueryTarget(target);
						assert.strictEqual(forwarded.owner(), 'dispatch');
						return super.allowRead(user, target, context);
					}
				}
				const root = new Query();
				assert.deepStrictEqual(await one(Gated.search(root, { user: restrictedUser })), expected(restrictedUser));
				assert.strictEqual(root.owner(), undefined);
				assert.strictEqual(root.tag, undefined);
				assertAuthored(root);
			});

			it('copies a frozen query object of a class', async function () {
				class FrozenQuery {
					constructor() {
						this.id = 'e1';
						this.select = authoredSelect();
						this.checkPermission = true;
						Object.freeze(this);
					}
				}
				const root = new FrozenQuery();
				for (const user of [broadUser, restrictedUser])
					assert.deepStrictEqual(plain(await getTable().get(root, { user })), expected(user));
				assertAuthored(root);
			});

			it('a denied principal stays denied on the same query object', async function () {
				class DenyRestricted extends getTable() {
					allowRead(user, target, context) {
						return user === restrictedUser ? false : super.allowRead(user, target, context);
					}
				}
				const root = searchRoot();
				for (let attempt = 0; attempt < 2; attempt++) {
					await assert.rejects(
						async () => rows(await DenyRestricted.search(root, { user: restrictedUser })),
						AccessViolation
					);
				}
				assert.deepStrictEqual(await one(DenyRestricted.search(root, { user: broadUser })), expected(broadUser));
				assertAuthored(root);
			});

			for (const asynchronous of [false, true]) {
				for (const operation of ['get', 'subscribe']) {
					it(`keeps a denied transport target armed for a fallback (${operation}, async=${asynchronous})`, async function () {
						let calls = 0;
						class Denied extends getTable() {
							allowRead() {
								calls++;
								return asynchronous ? Promise.resolve(false) : false;
							}
						}
						const root = markDispatchTarget(new RequestTarget('/e1'));
						root.checkPermission = true;
						root.select = ['id'];
						for (let attempt = 0; attempt < 2; attempt++) {
							await assert.rejects(
								async () =>
									operation === 'get'
										? Denied.get(root, { user: restrictedUser })
										: Denied.subscribe(root, undefined, { user: restrictedUser }),
								AccessViolation
							);
							assert.strictEqual(root.checkPermission, true);
						}
						assert.strictEqual(calls, 2);
					});
				}
			}
			it('async, throwing and rejecting allowRead overrides leave the query object armed', async function () {
				const verdicts = [
					async () => false,
					() => {
						throw new Error('policy failed');
					},
					async () => {
						throw new Error('policy unavailable');
					},
				];
				for (const verdict of verdicts) {
					class Gated extends getTable() {
						allowRead() {
							return verdict();
						}
					}
					const root = searchRoot();
					await assert.rejects(async () => rows(await Gated.search(root, { user: broadUser })), AccessViolation);
					assertAuthored(root);
				}
			});

			it('rejects a permission setter that ignores consumption after async admission', async function () {
				class Query {
					#permission = true;
					conditions = [{ attribute: 'id', value: 'e1' }];
					select = ['id'];
					get checkPermission() {
						return this.#permission;
					}
					set checkPermission(value) {
						if (value) this.#permission = value;
					}
					[CLONE_QUERY]() {
						return new Query();
					}
				}
				let calls = 0;
				class Gated extends getTable() {
					async allowRead(user, target, context) {
						if (++calls > 1) throw new Error('admission repeated');
						return super.allowRead(user, target, context);
					}
				}
				const root = new Query();
				await assert.rejects(async () => rows(Gated.search(root, { user: broadUser })), { statusCode: 500 });
				assert.strictEqual(calls, 1);
				assert.strictEqual(root.checkPermission, true);
			});

			it('rejects a permission setter that ignores receiving-context authority', async function () {
				class Query {
					#permission = broadUser.role.permission;
					id = 'e1';
					select = authoredSelect();
					get checkPermission() {
						return this.#permission;
					}
					set checkPermission(value) {
						if (typeof value === 'object') this.#permission = value;
					}
					[CLONE_QUERY]() {
						return new Query();
					}
				}
				const root = new Query();
				await assert.rejects(async () => getTable().get(root, { user: restrictedUser, authorize: true }), {
					statusCode: 500,
				});
				assert.strictEqual(root.checkPermission, broadUser.role.permission);
			});

			it('two principals authorizing one query object at the same time each get their own projection', async function () {
				let arrived = 0;
				let release;
				const released = new Promise((resolve) => (release = resolve));
				class Gated extends getTable() {
					async allowRead(user, target, context) {
						arrived++;
						await released;
						return super.allowRead(user, target, context);
					}
				}
				const root = searchRoot();
				const pending = [broadUser, restrictedUser].map((user) =>
					Promise.resolve(Gated.search(root, { user })).then(one)
				);
				const deadline = Date.now() + 5000;
				while (arrived < 2 && Date.now() < deadline) await delay(5);
				release();
				assert.strictEqual(arrived, 2, 'both authorizations were in flight together');
				assert.deepStrictEqual(await Promise.all(pending), [expected(broadUser), expected(restrictedUser)]);
				assertAuthored(root);
			});

			it('subscribe with one query object leaves it as written, for each principal', async function () {
				const root = { id: 'e1', checkPermission: true };
				for (const user of [broadUser, restrictedUser]) {
					const subscription = await getTable().subscribe(root, undefined, { user });
					assert.strictEqual(typeof subscription[Symbol.asyncIterator], 'function');
					subscription.end();
				}
				assert.strictEqual(root.checkPermission, true);
				assert.deepStrictEqual(Object.getOwnPropertySymbols(root), []);
			});
		});
	}

	describe('templates copied from a transport target', function () {
		const transportTarget = () => {
			const target = markDispatchTarget(new RequestTarget('/'));
			target.conditions = [{ attribute: 'id', value: 'e1' }];
			target.select = authoredSelect();
			target.checkPermission = true;
			return target;
		};
		const copies = {
			'spread': (target) => ({ ...target }),
			'Object.assign': (target) => Object.assign({}, target),
			'Object.assign onto a RequestTarget': (target) => Object.assign(new RequestTarget(), target),
			'lodash cloneDeep': (target) => cloneDeep({ ...target }),
			'structuredClone': (target) => structuredClone({ ...target }),
		};
		for (const [copyName, copy] of Object.entries(copies)) {
			for (const [order, users] of ORDERS) {
				it(`${copyName}, ${order}`, async function () {
					const template = copy(transportTarget());
					assert.deepStrictEqual(plain(template.conditions), [{ attribute: 'id', value: 'e1' }]);
					assertAuthored(template);
					for (const user of users)
						assert.deepStrictEqual(await one(FalseModeEmployee.search(template, { user })), expected(user));
					assertAuthored(template);
				});
			}
		}

		it('a transport target itself is authorized in place', async function () {
			const target = markDispatchTarget(new RequestTarget('/e1'));
			target.select = authoredSelect();
			target.checkPermission = restrictedUser.role.permission;
			assert.deepStrictEqual(plain(await Employee.get(target, { user: restrictedUser })), expected(restrictedUser));
			assert.strictEqual(target.checkPermission, false, 'the gate is consumed on the target itself');
			assert.strictEqual(target[AUTHORIZATION_SELECT], true);
			assert.deepStrictEqual(target.select[2].select, ['id', 'label'], 'the narrowed projection is on the target');
		});
	});

	describe('a query object an earlier authorization narrowed', function () {
		const stamp = (root) => {
			new Employee(null, { user: restrictedUser }).allowRead(restrictedUser, root, {});
			assert.strictEqual(root[AUTHORIZATION_SELECT], true);
			return root;
		};
		const stampedRoot = (extra) => stamp(searchRoot(extra));
		const stampedRecordRoot = () => stamp({ id: 'e1', select: authoredSelect(), checkPermission: true });
		const deniedUser = { role: { permission: {} } };
		const entries = {
			'search': [stampedRoot, (root, user) => one(Employee.search(root, { user }))],
			'get': [stampedRecordRoot, (root, user) => Employee.get(root, { user })],
			'false-mode search': [stampedRoot, (root, user) => one(FalseModeEmployee.search(root, { user }))],
			'false-mode get': [stampedRecordRoot, (root, user) => FalseModeEmployee.get(root, { user })],
			'direct instance search': [
				stampedRoot,
				(root, user) => one(new Employee(null, { user, transaction: undefined }).search(root)),
			],
		};
		for (const [entry, [create, run]] of Object.entries(entries)) {
			it(`reauthorizes ${entry} without widening the supplied selection`, async function () {
				const root = create();
				if (entry.endsWith('search')) root.isCollection = true;
				const snapshot = plain(root);
				for (const user of [restrictedUser, broadUser, restrictedUser])
					assert.deepStrictEqual(plain(await run(root, user)), expected(restrictedUser));
				await assert.rejects(async () => run(root, deniedUser), AccessViolation);
				assert.deepStrictEqual(plain(root), snapshot);
				assert.strictEqual(root[AUTHORIZATION_SELECT], true);
			});
		}

		for (const [mode, Store] of [
			['default', () => Employee],
			['false', () => FalseModeEmployee],
		]) {
			for (const priorRestricted of [true, false]) {
				for (const property of priorRestricted ? [undefined, 'department'] : ['department']) {
					for (const shape of ['plain', 'factory']) {
						it(`reauthorizes a narrowed ${mode}-mode ${shape} ${property ? 'property ' : ''}subscription (priorRestricted=${priorRestricted})`, async function () {
							const principal = cloneDeep(restrictedUser);
							principal.role.permission[database].tables.Employee.attribute_permissions = [
								{ attribute_name: 'id', read: true },
								{ attribute_name: 'name', read: true },
								...(property ? [{ attribute_name: 'department', read: true }] : []),
							];
							if (!priorRestricted) delete principal.role.permission[database].tables.Employee.attribute_permissions;
							class Query {
								id = 'e1';
								checkPermission = true;
								property = property;
								[CLONE_QUERY]() {
									return new Query();
								}
							}
							const root =
								shape === 'factory'
									? new Query()
									: { id: 'e1', checkPermission: true, ...(property ? { property } : {}) };
							new Employee(null, { user: principal }).allowRead(principal, root, {});
							const snapshot = plain(root);
							const narrower = cloneDeep(principal);
							narrower.role.permission[database].tables.Employee.attribute_permissions = [
								{ attribute_name: 'id', read: true },
								...(property ? [{ attribute_name: 'department', read: true }] : []),
							];
							for (const user of [principal, broadUser, narrower]) {
								const subscription = await Store().subscribe(root, undefined, { user });
								const deadline = new AbortController();
								try {
									const next = await Promise.race([
										subscription[Symbol.asyncIterator]().next(),
										delay(5000, undefined, { signal: deadline.signal }).then(() => {
											throw new Error('subscription did not deliver its current record');
										}),
									]);
									assert.strictEqual(next.done, false);
									assert.deepStrictEqual(
										plain(next.value.value),
										user === narrower
											? { id: 'e1' }
											: priorRestricted
												? { id: 'e1', name: 'Ada' }
												: { id: 'e1', name: 'Ada', departmentId: 'd1' }
									);
								} finally {
									deadline.abort();
									subscription.end();
								}
							}
							await assert.rejects(
								async () => Store().subscribe(root, undefined, { user: deniedUser }),
								AccessViolation
							);
							assert.deepStrictEqual(plain(root), snapshot);
						});
					}
				}
			}

			it('reauthorizes a spread transport target for the receiving principal', async function () {
				let recipient;
				class Forwarding extends Employee {
					get(target) {
						return Employee.get({ ...target, checkPermission: true }, { ...this.getContext(), user: recipient });
					}
				}
				for (const [outer, inner] of [
					[broadUser, restrictedUser],
					[restrictedUser, broadUser],
				]) {
					recipient = inner;
					const target = markDispatchTarget(new RequestTarget('/e1'));
					target.select = authoredSelect();
					target.checkPermission = true;
					assert.deepStrictEqual(plain(await Forwarding.get(target, { user: outer })), expected(restrictedUser));
				}
				recipient = deniedUser;
				const target = markDispatchTarget(new RequestTarget('/e1'));
				target.select = authoredSelect();
				target.checkPermission = true;
				await assert.rejects(async () => Forwarding.get(target, { user: broadUser }), AccessViolation);
			});

			it('is still served to a trusted read that asks for no authorization', async function () {
				const root = stampedRoot({ checkPermission: undefined });
				assert.deepStrictEqual(await one(Employee.search(root, {})), expected(restrictedUser));
			});

			it('observes a rejected body before attempting a query copy', async function () {
				let copies = 0;
				let actions = 0;
				class Recording extends Employee {
					put() {
						actions++;
					}
				}
				const root = new Proxy(stampedRecordRoot(), {
					ownKeys() {
						copies++;
						throw new Error('copy attempted');
					},
				});
				let rejectBody;
				const body = new Promise((_resolve, reject) => (rejectBody = reject));
				const pending = Recording.put(root, body, { user: broadUser });
				assert.strictEqual(copies, 0);
				rejectBody(new Error('bad body'));
				await assert.rejects(pending, /bad body/);
				assert.strictEqual(copies, 0);
				await assert.rejects(
					async () => Recording.put(root, Promise.resolve({ id: 'e1' }), { user: broadUser }),
					/copy attempted/
				);
				assert.strictEqual(copies, 1);
				assert.strictEqual(actions, 0);
			});

			for (const joined of [false, true]) {
				it(`reauthorizes only after a pending body settles and preserves body rejection (joined=${joined})`, async function () {
					const unhandled = [];
					const bodyError = new Error('bad body');
					const onUnhandled = (reason) => {
						if (reason === bodyError) unhandled.push(reason);
					};
					process.on('unhandledRejection', onUnhandled);
					try {
						let actions = 0;
						let admissions = 0;
						const data = { id: 'e9', name: 'Body' };
						class Recording extends Employee {
							static async getResource(...args) {
								await new Promise(setImmediate);
								return super.getResource(...args);
							}
							allowCreate(user, body) {
								admissions++;
								assert.strictEqual(body, data);
								return user === broadUser;
							}
							put(body) {
								actions++;
								assert.strictEqual(body, data);
							}
						}
						const root = stampedRoot({ id: 'e9' });
						const put = (body) => {
							const context = { user: broadUser };
							return joined
								? transaction(context, () => Recording.put(root, body, context))
								: Recording.put(root, body, context);
						};
						let resolveBody;
						const body = new Promise((resolve) => (resolveBody = resolve));
						const pending = put(body);
						assert.strictEqual(admissions, 0);
						assert.strictEqual(actions, 0);
						resolveBody(data);
						await pending;
						assert.strictEqual(admissions, 1);
						assert.strictEqual(actions, 1);
						await assert.rejects(async () => put(Promise.reject(bodyError)), /bad body/);
						await new Promise(setImmediate);
						assert.strictEqual(admissions, 1);
						assert.strictEqual(actions, 1);
						assert.deepStrictEqual(unhandled, []);
					} finally {
						process.off('unhandledRejection', onUnhandled);
					}
				});
			}
		}
	});

	describe('arming through the context', function () {
		let Gated;
		before(function () {
			Gated = class extends Employee {
				allowRead(user, target, context) {
					return user !== restrictedUser && super.allowRead(user, target, context);
				}
			};
		});
		async function withoutUnhandledRejections(run) {
			const unhandled = [];
			const onUnhandled = (reason) => unhandled.push(reason);
			process.on('unhandledRejection', onUnhandled);
			try {
				await run();
				await delay(50);
				assert.deepStrictEqual(unhandled, []);
			} finally {
				process.off('unhandledRejection', onUnhandled);
			}
		}

		it('gates a reused target while the arming dispatch still waits for its body, and after it fails', async function () {
			await withoutUnhandledRejections(async () => {
				const root = { id: 'e1' };
				const context = { user: restrictedUser, authorize: true };
				let rejectBody;
				const body = new Promise((_resolve, reject) => (rejectBody = reject));
				const put = Gated.put(root, body, context);
				await assert.rejects(async () => Gated.get(root, context), AccessViolation);
				rejectBody(new Error('bad body'));
				await assert.rejects(put, /bad body/);
				await assert.rejects(async () => Gated.get(root, context), AccessViolation);
				assert.strictEqual(root.checkPermission, true);
			});
		});

		it('allows trusted code to explicitly clear persistent arming', async function () {
			const root = { id: 'e1' };
			await assert.rejects(async () => Gated.get(root, { user: restrictedUser, authorize: true }), AccessViolation);
			assert.strictEqual(root.checkPermission, true);
			root.checkPermission = false;
			assert.strictEqual((await Gated.get(root, {})).id, 'e1');
		});

		it('fails on a frozen unarmed target without leaving its pending body unobserved', async function () {
			await withoutUnhandledRejections(async () => {
				const body = delay(10).then(() => Promise.reject(new Error('bad body')));
				await assert.rejects(
					async () => Gated.put(Object.freeze({ id: 'e1' }), body, { user: broadUser, authorize: true }),
					TypeError
				);
			});
		});
	});

	describe('cache disposition', function () {
		it('keeps diagnostic setters from interrupting cache operations', function () {
			const target = {
				set loadedFromSource(value) {
					throw new Error(`status rejected: ${value}`);
				},
			};
			assert.doesNotThrow(() => setLoadedFromSource(target, true));
			assert.doesNotThrow(() => setLoadedFromSource(target, false));
		});

		for (const [mode, getTable] of [
			['default', () => Label],
			['false', () => FalseModeLabel],
			['delegate', () => DelegatingLabel],
		]) {
			it(`reports each cache disposition once for a ${mode} target`, async function () {
				const id = `count-status-${mode}`;
				for (const expected of [true, false]) {
					let status;
					const writes = [];
					const target = {
						id,
						checkPermission: true,
						get loadedFromSource() {
							return status;
						},
						set loadedFromSource(value) {
							status = value;
							writes.push(value);
						},
					};
					await getTable().get(target, { user: restrictedUser });
					assert.deepStrictEqual(writes, [expected]);
				}
			});
		}

		for (const [shape, lock] of [
			[
				'throwing status',
				(target) =>
					Object.defineProperty(target, 'loadedFromSource', {
						set() {
							throw new Error('status rejected');
						},
					}),
			],
			['frozen', Object.freeze],
			['sealed', Object.seal],
			['readonly status', (target) => Object.defineProperty(target, 'loadedFromSource', { value: undefined })],
		]) {
			for (const [mode, getTable] of [
				['default', () => Label],
				['false', () => FalseModeLabel],
				['delegate', () => DelegatingLabel],
			]) {
				it(`serves cache misses and hits for a ${shape} ${mode} target`, async function () {
					const id = `locked-${shape}-${mode}`;
					const loadsBefore = sourceLoads;
					for (let read = 0; read < 2; read++) {
						const target = lock({ id, checkPermission: true });
						assert.deepStrictEqual(plain(await getTable().get(target, { user: restrictedUser })), {
							id,
							text: `label ${id}`,
						});
						assert.strictEqual(target.loadedFromSource, undefined);
						assert.strictEqual(target.checkPermission, true);
					}
					assert.strictEqual(sourceLoads, loadsBefore + 1);
				});
			}
		}

		for (const [name, getTable, authorize, armedOnQuery] of [
			['a false-mode get', () => FalseModeLabel, undefined, true],
			['a false-mode get armed through the context as well', () => FalseModeLabel, true, true],
			['a false-mode get replacing an explicit permission', () => FalseModeLabel, true, broadUser.role.permission],
			['a false-mode get armed only through the context', () => FalseModeLabel, true, false],
			['a default-mode get', () => Label, undefined, true],
			['a default-mode delegate', () => DelegatingLabel, undefined, true],
			['a default-mode get armed only through the context', () => Label, true, false],
		]) {
			it(`${name} records it on the caller's query object`, async function () {
				const id = `k-${name.replaceAll(' ', '-')}`;
				const query = () => (armedOnQuery ? { id, checkPermission: armedOnQuery } : { id });
				const loadsBefore = sourceLoads;
				const miss = query();
				assert.deepStrictEqual(plain(await getTable().get(miss, { user: restrictedUser, authorize })), {
					id,
					text: `label ${id}`,
				});
				assert.strictEqual(miss.loadedFromSource, true);
				assert.strictEqual(sourceLoads, loadsBefore + 1);
				const hit = query();
				await getTable().get(hit, { user: restrictedUser, authorize });
				assert.strictEqual(hit.loadedFromSource, false);
				assert.strictEqual(hit.checkPermission, armedOnQuery || true);
				assert.deepStrictEqual(Object.getOwnPropertySymbols(hit), []);
			});
		}
	});
});
