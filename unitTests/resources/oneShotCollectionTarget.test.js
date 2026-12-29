const assert = require('node:assert');
const { setupTestDBPath } = require('../testUtils');
const { table, resetDatabases } = require('#src/resources/databases');
const { setMainIsWorker } = require('#src/server/threads/manageThreads');
const { transaction } = require('#src/resources/transaction');
const { RequestTarget } = require('#src/resources/RequestTarget');
const { Resource } = require('#src/resources/Resource');
const { ClientError } = require('#src/utility/errors/hdbError');

describe('a one-shot collection target keeps every condition', function () {
	this.timeout(20000);
	let Rows, Guarded, Keyed;
	let hookReads;
	const RED = { attribute: 'color', value: 'red' };
	const LARGE = { attribute: 'size', value: 'L' };
	const user = { username: 'tester' };

	before(function () {
		setupTestDBPath();
		setMainIsWorker(true);
		const attributes = [
			{ name: 'id', isPrimaryKey: true, type: 'Int' },
			{ name: 'color', indexed: true },
			{ name: 'size', indexed: true },
		];
		Rows = table({ table: 'OneShotRows', database: 'one_shot_target', attributes });
		Keyed = table({
			table: 'OneShotKeyed',
			database: 'one_shot_target',
			attributes: [{ name: 'id', isPrimaryKey: true, type: 'String' }],
		});
		class GuardedRows extends table({ table: 'OneShotGuarded', database: 'one_shot_target', attributes }) {
			allowDelete(_user, target) {
				for (let read = 0; read < 2; read++)
					hookReads.push([...(target.conditions ?? target)].map((condition) => condition.attribute));
				return true;
			}
		}
		Guarded = GuardedRows;
	});

	after(async function () {
		await resetDatabases();
	});

	async function seed(Class = Rows) {
		hookReads = [];
		await transaction((context) =>
			Promise.all(
				[1, 2, 3, 4, 5, 6].map((id) =>
					Class.put({ id, color: id <= 3 ? 'red' : 'blue', size: id % 2 ? 'L' : 'S' }, context)
				)
			)
		);
		return async function remainingIds() {
			const ids = [];
			for await (const record of Class.search([{ attribute: 'id', comparator: 'greater_than_equal', value: 0 }]))
				ids.push(record.id);
			return ids.sort();
		};
	}

	async function cleanup(Class = Rows) {
		await transaction(async (context) => {
			for (let id = 1; id <= 6; id++) await Class.delete(id, context);
		});
	}

	function withRows(tableOf, body) {
		return async function () {
			const Class = tableOf();
			const remainingIds = await seed(Class);
			try {
				await body(remainingIds);
			} finally {
				await cleanup(Class);
			}
		};
	}

	const collection = (target) => Object.assign(target, { isCollection: true });
	function* generate(...conditions) {
		yield* conditions;
	}
	function failingAfterRed() {
		let closed = false;
		const iterator = (function* () {
			try {
				yield RED;
				throw new Error('conditions failed');
			} finally {
				closed = true;
			}
		})();
		return { iterator, closed: () => closed };
	}
	const oneShotShapes = {
		'an array iterator': (...conditions) => collection(conditions.values()),
		'a generator': (...conditions) => collection(generate(...conditions)),
		'an iterator helper': (...conditions) => collection(conditions.values().map((condition) => condition)),
		'a hand-written iterator object': (...conditions) => {
			let next = 0;
			return collection({
				next: () => (next < conditions.length ? { value: conditions[next++], done: false } : { done: true }),
				[Symbol.iterator]() {
					return this;
				},
			});
		},
	};
	const reusableShapes = {
		'an array': (...conditions) => collection([...conditions]),
		'a Set': (...conditions) => collection(new Set(conditions)),
	};
	const BOTH_DELETED = [2, 4, 5, 6];
	const HOOK_SAW_BOTH_TWICE = [
		['color', 'size'],
		['color', 'size'],
	];

	for (const [shape, build] of Object.entries(oneShotShapes)) {
		describe(`with ${shape}`, function () {
			it(
				'deletes only the rows every condition matches',
				withRows(
					() => Rows,
					async (remainingIds) => {
						await Rows.delete(build(RED, LARGE));
						assert.deepStrictEqual(await remainingIds(), BOTH_DELETED);
					}
				)
			);

			it(
				'applies a single condition as given',
				withRows(
					() => Rows,
					async (remainingIds) => {
						await Rows.delete(build(RED));
						assert.deepStrictEqual(await remainingIds(), [4, 5, 6]);
					}
				)
			);

			it(
				'deletes what the same target as an array deletes',
				withRows(
					() => Rows,
					async (remainingIds) => {
						await Rows.delete(reusableShapes['an array'](LARGE, RED));
						const viaArray = await remainingIds();
						await cleanup();
						await seed();
						await Rows.delete(build(LARGE, RED));
						assert.deepStrictEqual(await remainingIds(), viaArray);
					}
				)
			);

			it(
				'searches by every condition',
				withRows(
					() => Rows,
					async () => {
						const ids = [];
						for await (const record of Rows.search(build(RED, LARGE))) ids.push(record.id);
						assert.deepStrictEqual(ids, [1, 3]);
					}
				)
			);

			it(
				'gets by every condition',
				withRows(
					() => Rows,
					async () => {
						const ids = [];
						for await (const record of await Rows.get(build(RED, LARGE))) ids.push(record.id);
						assert.deepStrictEqual(ids, [1, 3]);
					}
				)
			);

			it(
				'leaves every condition to an allowDelete hook that reads them twice, then to the delete',
				withRows(
					() => Guarded,
					async (remainingIds) => {
						await Guarded.delete(build(RED, LARGE), { authorize: true, user });
						assert.deepStrictEqual(hookReads, HOOK_SAW_BOTH_TWICE);
						assert.deepStrictEqual(await remainingIds(), BOTH_DELETED);
					}
				)
			);
		});
	}

	it(
		'closes a failing one-shot target and deletes nothing',
		withRows(
			() => Rows,
			async (remainingIds) => {
				const { iterator, closed } = failingAfterRed();
				await assert.rejects(Rows.delete(collection(iterator)), /conditions failed/);
				assert.strictEqual(closed(), true);
				assert.deepStrictEqual(await remainingIds(), [1, 2, 3, 4, 5, 6]);
			}
		)
	);

	for (const [shape, build] of Object.entries(reusableShapes)) {
		it(
			`deletes by every condition of ${shape}`,
			withRows(
				() => Rows,
				async (remainingIds) => {
					await Rows.delete(build(RED, LARGE));
					assert.deepStrictEqual(await remainingIds(), BOTH_DELETED);
				}
			)
		);
	}

	it(
		'deletes one record by an explicit key',
		withRows(
			() => Rows,
			async (remainingIds) => {
				await Rows.delete(1);
				assert.deepStrictEqual(await remainingIds(), [2, 3, 4, 5, 6]);
			}
		)
	);

	describe('a one-shot conditions iterator', function () {
		const targets = {
			'on a RequestTarget': (conditions) => Object.assign(new RequestTarget(), { isCollection: true, conditions }),
			'on a plain object': (conditions) => ({ isCollection: true, conditions }),
		};

		for (const [where, build] of Object.entries(targets)) {
			it(
				`deletes only the rows every condition matches, ${where}`,
				withRows(
					() => Rows,
					async (remainingIds) => {
						await Rows.delete(build(generate(RED, LARGE)));
						assert.deepStrictEqual(await remainingIds(), BOTH_DELETED);
					}
				)
			);

			it(
				`is whole for an allowDelete hook that reads it twice, ${where}`,
				withRows(
					() => Guarded,
					async (remainingIds) => {
						await Guarded.delete(build(generate(RED, LARGE)), { authorize: true, user });
						assert.deepStrictEqual(hookReads, HOOK_SAW_BOTH_TWICE);
						assert.deepStrictEqual(await remainingIds(), BOTH_DELETED);
					}
				)
			);
		}

		it(
			'is refused, and nothing is deleted, when a getter-only conditions would be read by the table',
			withRows(
				() => Rows,
				async (remainingIds) => {
					const getterOnly = {
						isCollection: true,
						source: generate(RED, LARGE),
						get conditions() {
							return this.source;
						},
					};
					await assert.rejects(Rows.delete(getterOnly), ClientError);
					assert.deepStrictEqual(await remainingIds(), [1, 2, 3, 4, 5, 6]);
				}
			)
		);

		it(
			'is replayed to a consuming hook and the table when conditions is inherited and writable',
			withRows(
				() => Guarded,
				async (remainingIds) => {
					const target = Object.assign(Object.create({ conditions: generate(RED, LARGE) }), { isCollection: true });
					await Guarded.delete(target, { authorize: true, user: { username: 'u' } });
					assert.deepStrictEqual(hookReads, HOOK_SAW_BOTH_TWICE);
					assert.deepStrictEqual(await remainingIds(), BOTH_DELETED);
				}
			)
		);

		it(
			'is refused, unread and without calling its setter, when conditions is an accessor',
			withRows(
				() => Guarded,
				async (remainingIds) => {
					const writes = [];
					const source = generate(RED, LARGE);
					const accessor = {
						isCollection: true,
						get conditions() {
							return source;
						},
						set conditions(value) {
							writes.push(value);
						},
					};
					await assert.rejects(Guarded.delete(accessor, { authorize: true, user: { username: 'u' } }), ClientError);
					assert.deepStrictEqual(writes, []);
					assert.deepStrictEqual(hookReads, []);
					assert.deepStrictEqual([...source], [RED, LARGE]);
					assert.deepStrictEqual(await remainingIds(), [1, 2, 3, 4, 5, 6]);
				}
			)
		);

		it(
			'is refused, and nothing is deleted, when conditions is read-only',
			withRows(
				() => Guarded,
				async (remainingIds) => {
					const target = Object.defineProperty({ isCollection: true }, 'conditions', { value: generate(RED, LARGE) });
					await assert.rejects(Guarded.delete(target, { authorize: true, user: { username: 'u' } }), ClientError);
					assert.deepStrictEqual(hookReads, []);
					assert.deepStrictEqual(await remainingIds(), [1, 2, 3, 4, 5, 6]);
				}
			)
		);

		it(
			'closes a failing iterator and deletes nothing',
			withRows(
				() => Rows,
				async (remainingIds) => {
					const { iterator, closed } = failingAfterRed();
					await assert.rejects(Rows.delete({ isCollection: true, conditions: iterator }), /conditions failed/);
					assert.strictEqual(closed(), true);
					assert.deepStrictEqual(await remainingIds(), [1, 2, 3, 4, 5, 6]);
				}
			)
		);
	});

	describe('a key-only target', function () {
		async function remainingAfter(target) {
			await transaction((context) => Promise.all(['a', 'ab', 'b'].map((id) => Keyed.put({ id }, context))));
			try {
				await Keyed.delete(target);
				const ids = [];
				for await (const record of Keyed.search([{ attribute: 'id', comparator: 'greater_than_equal', value: '' }]))
					ids.push(record.id);
				return ids.sort();
			} finally {
				await transaction(async (context) => {
					for (const id of ['a', 'ab', 'b']) await Keyed.delete(id, context);
				});
			}
		}

		it('deletes exactly its key when marked as a collection, as the array form does', async function () {
			const viaArray = await remainingAfter(collection(['a']));
			assert.deepStrictEqual(viaArray, ['ab', 'b']);
			assert.deepStrictEqual(await remainingAfter(collection(['a'].values())), viaArray);
			assert.deepStrictEqual(await remainingAfter(collection(generate('a'))), viaArray);
		});
	});

	describe('the target a resource receives', function () {
		let received;
		class Probe extends Resource {
			delete(target) {
				received = { target, id: this.getId() };
				return true;
			}
			search(target) {
				received = { target, id: this.getId() };
				return [];
			}
		}

		it('is every condition of a one-shot target, in an array that keeps the properties set on it', async function () {
			const source = collection(generate(RED, LARGE));
			source.select = ['id'];
			await Probe.delete(source);
			assert(Array.isArray(received.target));
			assert.deepStrictEqual([...received.target], [RED, LARGE]);
			assert.strictEqual(received.target.isCollection, true);
			assert.deepStrictEqual(received.target.select, ['id']);
		});

		it('keeps the properties set on a one-shot target, but not its length, its index keys or its protocol', async function () {
			const source = collection(generate(RED, LARGE));
			Object.defineProperty(source, 'select', { value: ['id'], writable: false });
			Object.assign(source, { length: 0, 0: { attribute: 'other', value: 'x' } });
			Object.defineProperty(source, '__proto__', { value: {}, enumerable: true, writable: true, configurable: true });
			await Probe.delete(source);
			assert.deepStrictEqual([...received.target], [RED, LARGE]);
			assert.strictEqual(Object.getPrototypeOf(received.target), Array.prototype);
			assert.deepStrictEqual(received.target.select, ['id']);
			assert.strictEqual(received.target.length, 2);
		});

		it('is a one-shot target that yields nothing, as given', async function () {
			const empty = collection(generate());
			await Probe.delete(empty);
			assert.strictEqual(received.target, empty);
		});

		it('has a one-shot conditions iterator as an array, or as given when it yields nothing', async function () {
			await Probe.delete(Object.assign(new RequestTarget(), { isCollection: true, conditions: generate(RED, LARGE) }));
			assert.deepStrictEqual(received.target.conditions, [RED, LARGE]);
			const empty = generate();
			await Probe.delete(Object.assign(new RequestTarget(), { isCollection: true, conditions: empty }));
			assert.strictEqual(received.target.conditions, empty);
		});

		it('refuses a conditions iterator that cannot be written, leaving it unread', async function () {
			const conditions = generate(RED, LARGE);
			const target = Object.defineProperty({ isCollection: true }, 'conditions', { value: conditions });
			await assert.rejects(Probe.delete(target), ClientError);
			assert.deepStrictEqual([...conditions], [RED, LARGE]);
		});

		it('leaves a conditions iterator that cannot be written to the table for a read, unread', async function () {
			const conditions = generate(RED, LARGE);
			const target = Object.defineProperty({ isCollection: true }, 'conditions', { value: conditions });
			await Probe.search(target);
			assert.strictEqual(received.target.conditions, conditions);
			assert.deepStrictEqual([...conditions], [RED, LARGE]);
		});

		it('keeps the iterator it could not read as the conditions, whether it fails before or after a condition', async function () {
			const { iterator } = failingAfterRed();
			const failsFirst = {
				next() {
					throw new Error('conditions failed');
				},
				[Symbol.iterator]() {
					return this;
				},
			};
			for (const conditions of [iterator, failsFirst]) {
				const target = { isCollection: true, conditions };
				await assert.rejects(Probe.delete(target), /conditions failed/);
				assert.strictEqual(target.conditions, conditions);
			}
		});

		it('rejects a delete whose conditions getter throws, and throws from a search', async function () {
			const throwing = {
				isCollection: true,
				get conditions() {
					throw new Error('conditions failed');
				},
			};
			await assert.rejects(Probe.delete(throwing), /conditions failed/);
			assert.throws(() => Probe.search(throwing), /conditions failed/);
		});

		it('keeps the options set on a one-shot target through the key split, but not what it addresses', async function () {
			const options = { limit: 2, select: ['id'], checkPermission: false };
			await Probe.delete(Object.assign(['key'].values(), { isCollection: true, id: 'other', ...options }));
			assert.strictEqual(received.target.id, 'key');
			assert.notStrictEqual(received.target.isCollection, true);
			assert.strictEqual(received.target.limit, 2);
			assert.deepStrictEqual(received.target.select, ['id']);
			assert.strictEqual(received.target.checkPermission, false);
			await Probe.delete(Object.assign(['key', RED].values(), { limit: 2, select: ['id'] }));
			assert.deepStrictEqual([...received.target], [RED]);
			assert.strictEqual(received.target.limit, 2);
			assert.deepStrictEqual(received.target.select, ['id']);
		});

		it('keeps an own constructor value off the array it slices', async function () {
			await Probe.delete(Object.assign(['key', RED].values(), { constructor: 'not a constructor' }));
			assert.deepStrictEqual([...received.target], [RED]);
		});

		it('splits a key from conditions with the built-in slice, not an own one copied from the iterator', async function () {
			await Probe.delete(
				Object.assign(['key', RED].values(), {
					slice() {
						throw new Error('conditions failed');
					},
				})
			);
			assert.deepStrictEqual([...received.target], [RED]);
		});

		it(
			'keeps every condition of a conditions adapter that hands out one shared cursor',
			withRows(
				() => Rows,
				async (remainingIds) => {
					const shared = generate(RED, LARGE);
					const adapter = { next: () => shared.next(), [Symbol.iterator]: () => shared };
					await Rows.delete({ isCollection: true, conditions: adapter });
					assert.deepStrictEqual(await remainingIds(), BOTH_DELETED);
				}
			)
		);

		it(
			'keeps every condition of a target that hands out one shared cursor',
			withRows(
				() => Rows,
				async (remainingIds) => {
					const shared = generate(RED, LARGE);
					await Rows.delete(collection({ next: () => shared.next(), [Symbol.iterator]: () => shared }));
					assert.deepStrictEqual(await remainingIds(), BOTH_DELETED);
				}
			)
		);

		it('does not carry a prototype index or a name the array already has', async function () {
			const proto = { 0: { attribute: 'size', value: LARGE.value }, map: 'not a function', limit: 3 };
			const source = Object.assign(Object.create(proto), generate(RED, LARGE));
			const target = Object.setPrototypeOf(source, proto);
			Object.defineProperties(target, {
				next: { value: () => ({ done: true }) },
				[Symbol.iterator]: { value: () => [RED][Symbol.iterator]() },
			});
			await Probe.delete(Object.assign(target, { slice: undefined, sort: undefined }));
			assert.deepStrictEqual([...received.target], [RED]);
			assert.strictEqual(received.target.map, Array.prototype.map);
			assert.strictEqual(received.target.limit, 3);
		});

		it('carries a row filter and a limit held non-enumerably on a prototype', async function () {
			const rowFilter = () => true;
			const proto = {};
			Object.defineProperty(proto, 'rowFilter', { value: rowFilter });
			Object.defineProperty(proto, 'limit', { get: () => 2 });
			let next = 0;
			const source = Object.create(proto, {
				next: { value: () => (next++ ? { done: true } : { value: RED, done: false }) },
				[Symbol.iterator]: {
					value() {
						return this;
					},
				},
			});
			await Probe.delete(source);
			assert.strictEqual(received.target.rowFilter, rowFilter);
			assert.strictEqual(received.target.limit, 2);
		});

		it('refuses a conditions iterator that replaces its own property with an empty array', async function () {
			const target = { isCollection: true };
			target.conditions = {
				next() {
					target.conditions = [];
					return { done: true };
				},
				[Symbol.iterator]() {
					return this;
				},
			};
			received = undefined;
			await assert.rejects(Probe.delete(target), /changed while they were read/);
			assert.strictEqual(received, undefined);
		});

		it('refuses a conditions iterator that cannot be written when authorization is requested', async function () {
			const conditions = generate(RED, LARGE);
			const target = Object.defineProperty({ isCollection: true }, 'conditions', { value: conditions });
			assert.throws(() => Probe.search(target, { authorize: true }), ClientError);
			assert.deepStrictEqual([...conditions], [RED, LARGE]);
		});

		it('carries enumerable options held on a prototype, reading each once', async function () {
			let reads = 0;
			const proto = { limit: 3, select: ['id'] };
			Object.defineProperty(proto, 'checkPermission', {
				get() {
					reads++;
					return false;
				},
				enumerable: true,
			});
			let next = 0;
			const source = Object.create(proto, {
				next: { value: () => (next++ ? { done: true } : { value: RED, done: false }) },
				[Symbol.iterator]: {
					value() {
						return this;
					},
				},
			});
			await Probe.delete(source);
			assert.strictEqual(received.target.limit, 3);
			assert.deepStrictEqual(received.target.select, ['id']);
			assert.strictEqual(received.target.checkPermission, false);
			assert.strictEqual(reads, 1);
		});

		it('reads an inherited permission getter that is not enumerable once', async function () {
			let reads = 0;
			const proto = {};
			Object.defineProperty(proto, 'checkPermission', {
				get() {
					reads++;
					return false;
				},
			});
			let next = 0;
			const source = Object.create(proto, {
				next: { value: () => (next++ ? { done: true } : { value: RED, done: false }) },
				[Symbol.iterator]: {
					value() {
						return this;
					},
				},
			});
			await Probe.delete(source);
			assert.strictEqual(received.target.checkPermission, false);
			assert.strictEqual(reads, 1);
		});

		it('is refused, before the handler runs, when the target ignores the write of the conditions it read', async function () {
			const target = new Proxy(
				{ isCollection: true, conditions: generate(RED, LARGE) },
				{
					set() {
						return true;
					},
				}
			);
			received = undefined;
			await assert.rejects(Probe.delete(target), ClientError);
			assert.strictEqual(received, undefined);
		});

		it('refuses a conditions iterator that ends empty after changing its own property', async function () {
			const target = { isCollection: true };
			target.conditions = {
				next() {
					Object.defineProperty(target, 'conditions', { get: () => [], configurable: true });
					return { done: true };
				},
				[Symbol.iterator]() {
					return this;
				},
			};
			await assert.rejects(Probe.delete(target), /changed while they were read/);
		});

		it('reads an own permission getter once', async function () {
			let reads = 0;
			const source = Object.defineProperty([RED].values(), 'checkPermission', {
				get() {
					reads++;
					return false;
				},
				enumerable: true,
			});
			await Probe.delete(source);
			assert.strictEqual(reads, 1);
			assert.strictEqual(received.target.checkPermission, false);
		});

		it('rejects a delete whose iterator factory or option getter throws', async function () {
			const factory = {
				next: () => ({ done: true }),
				[Symbol.iterator]() {
					throw new Error('conditions failed');
				},
			};
			await assert.rejects(Probe.delete(factory), /conditions failed/);
			const option = Object.defineProperty([RED].values(), 'select', {
				get() {
					throw new Error('conditions failed');
				},
				enumerable: true,
			});
			await assert.rejects(Probe.delete(option), /conditions failed/);
		});

		it('reads a permission flag inherited by a one-shot target', async function () {
			let next = 0;
			const target = Object.create(
				{ checkPermission: false },
				{
					isCollection: { value: true, enumerable: true },
					next: { value: () => (next++ ? { done: true } : { value: RED, done: false }) },
					[Symbol.iterator]: {
						value() {
							return this;
						},
					},
				}
			);
			await Probe.delete(target);
			assert.strictEqual(received.target.checkPermission, false);
			assert.deepStrictEqual([...received.target], [RED]);
		});

		it('refuses, and calls no setter, when the iterator changes the conditions property while it is read', async function () {
			const writes = [];
			const target = { isCollection: true };
			target.conditions = (function* () {
				yield RED;
				Object.defineProperty(target, 'conditions', {
					get: () => [],
					set: (value) => {
						writes.push(value);
					},
					configurable: true,
				});
			})();
			await assert.rejects(Probe.delete(target), /changed while they were read/);
			assert.deepStrictEqual(writes, []);
		});

		it('rejects a delete whose one-shot target fails, and throws from a search', async function () {
			const failing = () => collection(failingAfterRed().iterator);
			await assert.rejects(Probe.delete(failing()), /conditions failed/);
			assert.throws(() => Probe.search(failing()), /conditions failed/);
		});

		it('has a conditions member that is not an iterator, untouched', async function () {
			const notIterable = { next: () => ({ done: true }) };
			await Probe.delete(Object.assign(new RequestTarget(), { isCollection: true, conditions: notIterable }));
			assert.strictEqual(received.target.conditions, notIterable);
		});

		it('is a reusable target, untouched', async function () {
			for (const build of Object.values(reusableShapes)) {
				const target = build(RED, LARGE);
				await Probe.delete(target);
				assert.strictEqual(received.target, target);
				assert.strictEqual(received.id, undefined);
			}
		});

		it('is the same for a leading key in a one-shot target as in an array', async function () {
			await Probe.delete(['key', RED, LARGE]);
			const viaArray = received;
			await Probe.delete(['key', RED, LARGE].values());
			assert.deepStrictEqual(
				{ ...received, target: [...received.target] },
				{ ...viaArray, target: [...viaArray.target] }
			);
		});

		it('is the key for an explicit key', async function () {
			await Probe.delete('key');
			assert.strictEqual(received.id, 'key');
		});
	});
});
