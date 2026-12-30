'use strict';
const assert = require('node:assert');
const vm = require('node:vm');
const { table } = require('#src/resources/databases');
const { transaction } = require('#src/resources/transaction');
const {
	GenericTrackedObject,
	assignTrackedAccessors,
	collapseChanges,
	collapseData,
	hasChanges,
	plainPayload,
	updateAndFreeze,
} = require('#src/resources/tracked');
const { setupTestDBPath } = require('../testUtils');
const { waitFor } = require('../waitFor');
const { setMainIsWorker } = require('#src/server/threads/manageThreads');

const WHEN = 1_700_000_000_000;
const stored = () => ({
	name: 'orig',
	count: 1,
	when: new Date(WHEN),
	bytes: Buffer.from([1, 2, 3]),
	inner: { deep: 1, more: { x: 1 } },
	list: [{ a: 1 }, 2],
});
const PLAIN_KEYS = Object.keys(stored());
// what a saved value holds, without the prototypes and Buffer classes the decoder picks
const plain = (value) =>
	JSON.parse(
		JSON.stringify(value, function (key, item) {
			const raw = this[key];
			if (raw instanceof Date) return { date: raw.getTime() };
			if (raw instanceof Uint8Array) return { bytes: Array.from(raw) };
			return item;
		})
	);

function containsTracked(value, seen = new Set()) {
	if (value === null || typeof value !== 'object' || seen.has(value)) return false;
	seen.add(value);
	if (typeof value.getRecord === 'function') return true;
	if (value instanceof Date || ArrayBuffer.isView(value)) return false;
	return Object.values(value).some((child) => containsTracked(child, seen));
}

const REFUSED = { statusCode: 409, message: /Can not modify an update instance after it has been saved/ };

describe('Nested objects of a tracked record behave like the plain objects they stand for', () => {
	let NestedTable;
	let sequence = 0;

	const nestedProperties = [
		{ name: 'name', type: 'String' },
		{ name: 'count', type: 'Int' },
		{ name: 'when', type: 'Date' },
		{ name: 'bytes', type: 'Bytes' },
		{ name: 'inner', type: 'Any' },
		{ name: 'list', type: 'Any' },
		{ name: 'absent', type: 'String' },
	];

	before(function () {
		setupTestDBPath();
		setMainIsWorker(true);
		NestedTable = table({
			table: 'NestedTracked',
			database: 'test_nested_tracked',
			audit: true,
			sealed: false,
			attributes: [
				{ name: 'id', isPrimaryKey: true },
				{ name: 'title', type: 'String' },
				{ name: 'anyMeta', type: 'Any' },
				{ name: 'typedMeta', type: 'NestedMeta', properties: nestedProperties },
				{ name: 'items', type: 'array', elements: { type: 'NestedMeta', properties: nestedProperties } },
			],
		});
	});

	const attributeSurface = (attribute) => ({
		seed: (value) => ({ [attribute]: value }),
		read: (record) => record[attribute],
		assign: (record, value) => (record[attribute] = value),
	});
	const elementSurface = (attribute) => ({
		seed: (value) => ({ [attribute]: [value, { name: 'sibling' }] }),
		read: (record) => record[attribute][0],
		assign: (record, value) => (record[attribute][0] = value),
	});
	const surfaces = {
		'a declared Any attribute': attributeSurface('anyMeta'),
		'a schema-declared nested type': attributeSurface('typedMeta'),
		'an undeclared attribute': attributeSurface('extraMeta'),
		'an object inside a declared array': elementSurface('items'),
		'an object inside an undeclared array': elementSurface('extraItems'),
	};

	async function seed(surface, value = stored()) {
		const id = `nested-${++sequence}`;
		await NestedTable.put(id, { title: 't', ...surface.seed(value) });
		return id;
	}
	async function historyLength(id) {
		return (await NestedTable.getHistoryOfRecord(id)).length;
	}

	for (const [description, surface] of Object.entries(surfaces)) {
		describe(description, () => {
			it('keeps the other fields when it is spread into its replacement', async () => {
				const id = await seed(surface);
				await transaction(async (context) => {
					const record = await NestedTable.update(id, context);
					surface.assign(record, { ...surface.read(record), note: 'x' });
				});
				assert.deepStrictEqual(plain(surface.read(await NestedTable.get(id))), plain({ ...stored(), note: 'x' }));
			});

			it('enumerates, spreads, assigns and answers `in` as the plain object does', async () => {
				const id = await seed(surface);
				const plainObject = stored();
				await transaction(async (context) => {
					const record = await NestedTable.update(id, context);
					const nested = surface.read(record);
					assert.deepStrictEqual(Object.keys(nested), PLAIN_KEYS);
					assert.deepStrictEqual(Reflect.ownKeys(nested), PLAIN_KEYS);
					assert.deepStrictEqual(plain(Object.fromEntries(Object.entries(nested))), plain(plainObject));
					assert.deepStrictEqual(plain(Object.values(nested)), plain(Object.values(plainObject)));
					assert.deepStrictEqual(plain(Object.assign({}, nested)), plain(plainObject));
					assert.deepStrictEqual(plain({ ...nested }), plain(plainObject));
					const { name, ...rest } = nested;
					assert.strictEqual(name, 'orig');
					assert.deepStrictEqual(Object.keys(rest), PLAIN_KEYS.slice(1));
					const visited = [];
					for (const key in nested) visited.push(key);
					assert.deepStrictEqual(visited, PLAIN_KEYS);
					for (const key of [...PLAIN_KEYS, 'absent', 'nowhere', 'toString', 'set', 'getRecord']) {
						assert.strictEqual(key in nested, key in plainObject, `${key} in`);
						assert.strictEqual(Object.hasOwn(nested, key), Object.hasOwn(plainObject, key), `hasOwn ${key}`);
						assert.strictEqual(nested.hasOwnProperty(key), Object.hasOwn(plainObject, key), `hasOwnProperty ${key}`);
						assert.strictEqual(
							nested.propertyIsEnumerable(key),
							Object.hasOwn(plainObject, key),
							`propertyIsEnumerable ${key}`
						);
					}
					assert.deepStrictEqual(plain(Object.keys(nested.inner)), ['deep', 'more']);
					assert.deepStrictEqual(plain({ ...nested.inner.more }), { x: 1 });
				});
			});

			it('includes assigned keys, in the order a plain object has', async () => {
				const id = await seed(surface);
				await transaction(async (context) => {
					const record = await NestedTable.update(id, context);
					const nested = surface.read(record);
					nested.count = 2;
					nested.added = { y: 1 };
					assert.deepStrictEqual(Object.keys(nested), [...PLAIN_KEYS, 'added']);
					assert.deepStrictEqual(plain({ ...nested }), plain({ ...stored(), count: 2, added: { y: 1 } }));
					assert.strictEqual('added' in nested, true);
				});
				assert.deepStrictEqual(
					plain(surface.read(await NestedTable.get(id))),
					plain({ ...stored(), count: 2, added: { y: 1 } })
				);
			});

			it('removes a deleted key from the stored record', async () => {
				const id = await seed(surface);
				await transaction(async (context) => {
					const record = await NestedTable.update(id, context);
					const nested = surface.read(record);
					assert.strictEqual(delete nested.count, true);
					assert.strictEqual(nested.count, undefined);
					assert.strictEqual('count' in nested, false);
					assert.strictEqual(Object.hasOwn(nested, 'count'), false);
					assert.deepStrictEqual(
						Object.keys(nested),
						PLAIN_KEYS.filter((key) => key !== 'count')
					);
					assert.strictEqual(hasChanges(record), true);
				});
				const saved = surface.read(await NestedTable.get(id));
				const { count, ...expected } = stored();
				assert.strictEqual(count, 1);
				assert.strictEqual(Object.hasOwn(saved, 'count'), false);
				assert.deepStrictEqual(plain(saved), plain(expected));
			});

			it('stores a key that was changed and then deleted, or deleted and then assigned, as it was left', async () => {
				const id = await seed(surface);
				await transaction(async (context) => {
					const record = await NestedTable.update(id, context);
					const nested = surface.read(record);
					nested.count = 5;
					delete nested.count;
					nested.inner.deep = 2;
					delete nested.inner;
					delete nested.name;
					nested.name = 'again';
					assert.deepStrictEqual(Object.keys(nested), ['when', 'bytes', 'list', 'name']);
				});
				const saved = surface.read(await NestedTable.get(id));
				const { when, bytes, list } = stored();
				assert.deepStrictEqual(plain(saved), plain({ when, bytes, list, name: 'again' }));
			});

			it('stores nothing for a key that was added and then deleted', async () => {
				const id = await seed(surface);
				const history = await historyLength(id);
				await transaction(async (context) => {
					const record = await NestedTable.update(id, context);
					const nested = surface.read(record);
					nested.temporary = 'x';
					delete nested.temporary;
					assert.strictEqual('temporary' in nested, false);
					assert.strictEqual(delete nested.nowhere, true);
					assert.strictEqual(hasChanges(record), false);
				});
				assert.strictEqual(await historyLength(id), history);
				await transaction(async (context) => {
					const record = await NestedTable.update(id, context);
					const nested = surface.read(record);
					nested.temporary = 'x';
					delete nested.temporary;
					nested.count = 7;
				});
				assert.deepStrictEqual(plain(surface.read(await NestedTable.get(id))), plain({ ...stored(), count: 7 }));
			});

			it('saves nothing when it is only read or enumerated', async () => {
				const id = await seed(surface);
				const history = await historyLength(id);
				const before = await NestedTable.get(id);
				await transaction(async (context) => {
					const record = await NestedTable.update(id, context);
					const nested = surface.read(record);
					Object.keys(nested);
					Object.entries(nested);
					({ ...nested });
					Object.assign({}, nested);
					JSON.stringify(nested);
					Object.getOwnPropertyDescriptors(nested);
					for (const key in nested) nested[key];
					'count' in nested;
					({ ...nested.inner.more });
					nested.list.map((element) => ({ ...element }));
					assert.strictEqual(hasChanges(nested), false);
					assert.strictEqual(hasChanges(record), false);
					assert.strictEqual(collapseChanges(record, record.getChanges()), undefined);
				});
				assert.strictEqual(await historyLength(id), history);
				assert.strictEqual((await NestedTable.get(id)).getUpdatedTime?.(), before.getUpdatedTime?.());
			});

			it('hands out Date and Bytes values as copies, also through a property descriptor', async () => {
				const id = await seed(surface);
				await transaction(async (context) => {
					const record = await NestedTable.update(id, context);
					const nested = surface.read(record);
					const descriptor = Object.getOwnPropertyDescriptor(nested, 'when');
					assert.strictEqual(descriptor.enumerable, true);
					assert.strictEqual(descriptor.configurable, true);
					assert.strictEqual(descriptor.value.getTime(), WHEN);
					descriptor.value.setTime(0);
					Object.getOwnPropertyDescriptor(nested, 'bytes').value[0] = 99;
					Object.getOwnPropertyDescriptors(nested).when.value.setTime(1);
					Object.values(nested)[2].setTime(2);
					({ ...nested }).bytes[1] = 99;
					Object.assign({}, nested).when.setTime(3);
					assert.strictEqual(hasChanges(record), false);
					record.title = 'saved';
				});
				const saved = await NestedTable.get(id);
				assert.strictEqual(saved.title, 'saved');
				assert.deepStrictEqual(plain(surface.read(saved)), plain(stored()));
			});

			it('refuses a delete, an assignment and a definition once the write has closed', async () => {
				const id = await seed(surface);
				let nested, inner;
				await transaction(async (context) => {
					const record = await NestedTable.update(id, context);
					nested = surface.read(record);
					inner = nested.inner;
					nested.count = 2;
				});
				assert.throws(() => (nested.count = 3), REFUSED);
				assert.throws(() => delete nested.count, REFUSED);
				assert.throws(() => delete nested.name, REFUSED);
				assert.throws(() => delete inner.deep, REFUSED);
				assert.throws(() => Object.defineProperty(nested, 'count', { value: 3 }), REFUSED);
				assert.strictEqual(nested.count, 2);
				assert.strictEqual(nested.name, 'orig');
				assert.deepStrictEqual(plain(surface.read(await NestedTable.get(id))), plain({ ...stored(), count: 2 }));
			});

			it('unwraps the tracked children a spread carries before the record is stored', async () => {
				const id = await seed(surface);
				await transaction(async (context) => {
					const record = await NestedTable.update(id, context);
					const nested = surface.read(record);
					const copy = { ...nested, wrapped: { again: { ...nested.inner }, all: [nested.inner, ...nested.list] } };
					copy.inner.deep = 9;
					surface.assign(record, copy);
					const patch = collapseChanges(record, record.getChanges());
					assert.strictEqual(containsTracked(patch), false);
				});
				const saved = surface.read(await NestedTable.get(id));
				assert.strictEqual(containsTracked(saved), false);
				const inner = { deep: 9, more: { x: 1 } };
				assert.deepStrictEqual(
					plain(saved),
					plain({ ...stored(), inner, wrapped: { again: { ...stored().inner }, all: [inner, { a: 1 }, 2] } })
				);
				await transaction(async (context) => {
					const record = await NestedTable.update(id, context);
					surface.read(record).inner.deep = 10;
				});
				assert.strictEqual(surface.read(await NestedTable.get(id)).inner.deep, 10);
			});
		});
	}

	it('works on an instance resource through this.<obj>', async () => {
		class InstanceTable extends NestedTable {
			static loadAsInstance = true;
			async post(data) {
				this.update();
				this.anyMeta = { ...this.anyMeta, note: data.note };
				delete this.extraMeta.count;
				return Object.keys(this.anyMeta);
			}
		}
		await NestedTable.put('instance', { anyMeta: stored(), extraMeta: stored() });
		const keys = await transaction((context) => InstanceTable.post('instance', { note: 'x' }, context));
		assert.deepStrictEqual(keys, [...PLAIN_KEYS, 'note']);
		const saved = await NestedTable.get('instance');
		assert.deepStrictEqual(plain(saved.anyMeta), plain({ ...stored(), note: 'x' }));
		assert.strictEqual('count' in saved.extraMeta, false);
	});

	it('deletes the same way through the delete and deleteProperty methods', async () => {
		await NestedTable.put('methods', { anyMeta: { a: 1, b: 2, c: 3 } });
		await transaction(async (context) => {
			const record = await NestedTable.update('methods', context);
			record.anyMeta.delete('a');
			record.anyMeta.deleteProperty('b');
			record.anyMeta.set('d', 4);
			assert.strictEqual(record.anyMeta.get('d'), 4);
			assert.strictEqual(record.anyMeta.getProperty('c'), 3);
		});
		assert.deepStrictEqual(plain((await NestedTable.get('methods')).anyMeta), { c: 3, d: 4 });
	});

	it('keeps a deep delete, a delete in an array element, and an edit of a deleted child apart', async () => {
		await NestedTable.put('deep', { anyMeta: { a: { b: { c: 1, d: 2 } }, items: [{ k: 1, j: 2 }], gone: { x: 1 } } });
		await transaction(async (context) => {
			const record = await NestedTable.update('deep', context);
			const { gone } = record.anyMeta;
			delete record.anyMeta.a.b.c;
			delete record.anyMeta.items[0].k;
			delete record.anyMeta.gone;
			gone.x = 2;
		});
		assert.deepStrictEqual(plain((await NestedTable.get('deep')).anyMeta), { a: { b: { d: 2 } }, items: [{ j: 2 }] });
	});

	it('keeps the declared type checks and the undefined a caller assigns', async () => {
		await NestedTable.put('typed', { typedMeta: stored() });
		await transaction(async (context) => {
			const record = await NestedTable.update('typed', context);
			assert.throws(() => (record.typedMeta.count = 'x'), /count must be an integer/);
			assert.throws(() => Object.defineProperty(record.typedMeta, 'count', { value: 'x' }), /count must be an integer/);
			assert.strictEqual(record.typedMeta.absent, undefined);
			assert.strictEqual(hasChanges(record), false);
			record.anyMeta = { a: 1 };
			record.anyMeta.b = undefined;
			assert.deepStrictEqual(Object.keys(record.anyMeta), ['a', 'b']);
		});
		await transaction(async (context) => {
			const record = await NestedTable.update('typed', context);
			record.anyMeta.c = undefined;
			assert.strictEqual('c' in record.anyMeta, true);
			assert.strictEqual(Object.hasOwn(record.anyMeta, 'c'), true);
		});
		assert.strictEqual((await NestedTable.get('typed')).typedMeta.count, 1);
	});

	it('stores a Buffer and a Date as they were assigned, whatever is done to a property descriptor', async () => {
		await NestedTable.put('buffer', { anyMeta: { k: 1 } });
		await transaction(async (context) => {
			const record = await NestedTable.update('buffer', context);
			record.anyMeta.bytes = Buffer.from([7, 8]);
			record.anyMeta.when = new Date(WHEN);
			record.anyMeta.list = vm.runInNewContext('[1, { a: 2 }]');
			const descriptors = Object.getOwnPropertyDescriptors(record.anyMeta);
			descriptors.bytes.value[0] = 0;
			descriptors.when.value.setTime(0);
		});
		const { bytes, when, list } = (await NestedTable.get('buffer')).anyMeta;
		assert.deepStrictEqual(plain(list), [1, { a: 2 }]);
		assert.strictEqual(when.getTime(), WHEN);
		assert.ok(bytes instanceof Uint8Array);
		assert.deepStrictEqual(Array.from(bytes), [7, 8]);
	});

	it('treats stored keys named like tracked methods, operations and Object members as data', async () => {
		const data = {
			set: 1,
			get: 2,
			delete: 3,
			getRecord: 'r',
			getChanges: 'c',
			then: 't',
			constructor: 'part',
			toString: 's',
			operation: { __op__: 'add', value: 3, other: 1 },
		};
		await NestedTable.put('names', { anyMeta: data, title: 't' });
		const history = await historyLength('names');
		await transaction(async (context) => {
			const record = await NestedTable.update('names', context);
			assert.deepStrictEqual(Object.keys(record.anyMeta), Object.keys(data));
			for (let i = 0; i < 2; i++) assert.deepStrictEqual(plain({ ...record.anyMeta, operation: null }).set, 1);
			const copy = { ...record.anyMeta };
			assert.deepStrictEqual({ ...copy, operation: { ...copy.operation } }, data);
			assert.strictEqual(hasChanges(record), false);
		});
		assert.strictEqual(await historyLength('names'), history);
		await transaction(async (context) => {
			const record = await NestedTable.update('names', context);
			record.anyMeta = { ...record.anyMeta, note: 'x' };
		});
		await transaction(async (context) => {
			const record = await NestedTable.update('names', context);
			record.anyMeta.operation.other = 2;
			record.anyMeta.set = 9;
		});
		const saved = (await NestedTable.get('names')).anyMeta;
		assert.deepStrictEqual(
			{ ...saved, operation: { ...saved.operation } },
			{ ...data, set: 9, note: 'x', operation: { ...data.operation, other: 2 } }
		);
	});

	it('unwraps tracked objects in an object made in another realm', async () => {
		await NestedTable.put('realm', { anyMeta: stored(), extraMeta: stored() });
		const spread = vm.runInNewContext('(source) => ({ ...source, list: [source.inner] })');
		await transaction(async (context) => {
			const record = await NestedTable.update('realm', context);
			record.anyMeta = spread(record.anyMeta);
			record.extraMeta = spread(record.extraMeta);
			const patch = collapseChanges(record, record.getChanges());
			assert.strictEqual(containsTracked(patch), false);
			assert.deepStrictEqual(Object.keys(patch), ['anyMeta', 'extraMeta']);
		});
		const saved = await NestedTable.get('realm');
		const expected = plain({ ...stored(), list: [stored().inner] });
		assert.deepStrictEqual(plain(saved.anyMeta), expected);
		assert.deepStrictEqual(plain(saved.extraMeta), expected);
	});

	it('unwraps tracked objects in a payload given to put, patch, create and update', async () => {
		await NestedTable.put('payload', { title: 't', anyMeta: stored(), typedMeta: stored() });
		await transaction(async (context) => {
			const record = await NestedTable.update('payload', context);
			record.anyMeta.inner.deep = 5;
			await NestedTable.put('payload-put', { anyMeta: { ...record.anyMeta }, extraMeta: record.typedMeta }, context);
			await NestedTable.put('payload-root', { ...record.anyMeta }, context);
			await NestedTable.put('payload-nested-root', record.anyMeta, context);
			await NestedTable.create({ id: 'payload-create', anyMeta: { ...record.anyMeta } }, context);
			await NestedTable.update('payload-update', { anyMeta: { ...record.anyMeta } }, context);
			await NestedTable.put('payload-patch', { title: 'p' }, context);
		});
		await transaction(async (context) => {
			const record = await NestedTable.update('payload', context);
			await NestedTable.patch('payload-patch', { anyMeta: { ...record.anyMeta } }, context);
		});
		const edited = plain({ ...stored(), inner: { deep: 5, more: { x: 1 } } });
		assert.deepStrictEqual(plain((await NestedTable.get('payload-put')).anyMeta), edited);
		assert.deepStrictEqual(plain((await NestedTable.get('payload-put')).extraMeta), plain(stored()));
		for (const id of ['payload-root', 'payload-nested-root']) {
			const { name, count, when, bytes, inner, list } = await NestedTable.get(id);
			assert.deepStrictEqual(plain({ name, count, when, bytes, inner, list }), edited, id);
		}
		for (const id of ['payload-create', 'payload-update', 'payload-patch'])
			assert.deepStrictEqual(plain((await NestedTable.get(id)).anyMeta), edited, id);
		assert.strictEqual((await NestedTable.get('payload-patch')).title, 'p');
	});

	it('returns the record it wrote from create, and saves a declared property named like an Object member', async () => {
		const Timed = table({
			table: 'NestedTimed',
			database: 'test_nested_tracked',
			attributes: [
				{ name: 'id', isPrimaryKey: true },
				{ name: 'constructor', type: 'String' },
				{ name: 'meta', type: 'Any' },
				{ name: 'createdAt', type: 'Date', assignCreatedTime: true },
				{ name: 'updatedAt', type: 'Date', assignUpdatedTime: true },
			],
		});
		class Returning extends Timed {
			static loadAsInstance = false;
		}
		await Timed.put('timed', { constructor: 'c', meta: stored() });
		let created;
		await transaction(async (context) => {
			const record = await Timed.update('timed', context);
			created = await Returning.create(
				{ id: 'timed-create', constructor: 'c', meta: { ...record.meta, note: 'n' } },
				context
			);
		});
		assert.ok(created.createdAt);
		assert.ok(created.updatedAt);
		assert.strictEqual(containsTracked(created), false);
		assert.strictEqual(created.id, 'timed-create');
		assert.deepStrictEqual(plain((await Timed.get('timed-create')).meta), plain({ ...stored(), note: 'n' }));

		await transaction(async (context) => {
			const record = await Timed.update('timed', context);
			record.meta = { ...record.meta, note: 'n' };
			await record.put();
		});
		assert.deepStrictEqual(plain((await Timed.get('timed')).meta), plain({ ...stored(), note: 'n' }));
	});

	it('does not tie an instance to the nested object it was updated from', async () => {
		await NestedTable.put('tie', { anyMeta: { a: 1, when: new Date(WHEN), bytes: Buffer.from([1]) } });
		await NestedTable.put('tie-target', { title: 't' });
		await transaction(async (context) => {
			const record = await NestedTable.update('tie', context);
			const target = await NestedTable.update('tie-target', record.anyMeta, context);
			target.title = 'edited';
			target.when.setTime(0);
			target.bytes[0] = 0;
		});
		const target = await NestedTable.get('tie-target');
		assert.strictEqual(target.title, 'edited');
		assert.strictEqual(target.a, 1);
		assert.deepStrictEqual(
			plain((await NestedTable.get('tie')).anyMeta),
			plain({ a: 1, when: new Date(WHEN), bytes: Buffer.from([1]) })
		);
	});

	it('gives a caching source plain data, and stores plain data the source returns', async () => {
		const received = [];
		let sourced;
		const Sourced = table({
			table: 'NestedSourced',
			database: 'test_nested_tracked',
			audit: true,
			attributes: [
				{ name: 'id', isPrimaryKey: true },
				{ name: 'title', type: 'String' },
				{ name: 'anyMeta', type: 'Any' },
			],
		});
		Sourced.sourcedFrom({
			get: () => sourced,
			patch: (id, data) => void received.push(['patch', data]),
			put: (id, data) => void received.push(['put', data]),
		});
		await NestedTable.put('source', { anyMeta: stored() });
		await transaction(async (context) => {
			const record = await NestedTable.update('source', context);
			sourced = { title: 's', anyMeta: { ...record.anyMeta } };
		});
		assert.strictEqual(containsTracked(sourced), true);
		assert.deepStrictEqual(plain((await Sourced.get('one')).anyMeta), plain(stored()));
		assert.strictEqual(containsTracked(await Sourced.get('one')), false);
		await transaction(async (context) => {
			const record = await Sourced.update('one', context);
			Object.keys(record.anyMeta);
		});
		assert.deepStrictEqual(received, []);
		await transaction(async (context) => {
			const record = await Sourced.update('one', context);
			record.anyMeta = { ...record.anyMeta, note: 'x' };
			delete record.anyMeta.count;
		});
		await transaction(async (context) => {
			const record = await Sourced.update('one', context);
			await Sourced.put('two', { anyMeta: { ...record.anyMeta } }, context);
		});
		const { count, ...expected } = { ...stored(), note: 'x' };
		assert.strictEqual(count, 1);
		assert.deepStrictEqual(
			received.map(([method]) => method),
			['patch', 'put']
		);
		for (const [method, data] of received) {
			assert.strictEqual(containsTracked(data), false, method);
			assert.deepStrictEqual(plain(data.anyMeta), plain(expected), method);
			assert.strictEqual(Object.hasOwn(data.anyMeta, 'count'), false, method);
		}
	});

	it('stores what a source returns in a field that cannot be reassigned', async () => {
		let sourced;
		const ReadOnlySourced = table({
			table: 'NestedReadOnlySourced',
			database: 'test_nested_tracked',
			attributes: [{ name: 'id', isPrimaryKey: true }, { name: 'anyMeta' }],
		});
		ReadOnlySourced.sourcedFrom({ get: () => sourced });
		await NestedTable.put('read-only-source', { anyMeta: stored() });
		await transaction(async (context) => {
			const record = await NestedTable.update('read-only-source', context);
			sourced = Object.defineProperty({ id: 'one' }, 'anyMeta', { value: record.anyMeta, enumerable: true });
		});
		const first = await ReadOnlySourced.get('one');
		assert.strictEqual(containsTracked(first), false);
		await waitFor(() => ReadOnlySourced.primaryStore.getEntry('one')?.value, { message: 'the fill to commit' });
		assert.deepStrictEqual(plain(ReadOnlySourced.primaryStore.getEntry('one').value.anyMeta), plain(stored()));
	});

	it('gives a published message to the source as plain data', async () => {
		const messages = [];
		const Published = table({
			table: 'NestedPublished',
			database: 'test_nested_tracked',
			audit: true,
			attributes: [{ name: 'id', isPrimaryKey: true }, { name: 'anyMeta' }],
		});
		Published.sourcedFrom({ publish: (id, message) => void messages.push(message) });
		await NestedTable.put('publish', { anyMeta: stored() });
		await transaction(async (context) => {
			const record = await NestedTable.update('publish', context);
			await Published.publish('spread', { anyMeta: { ...record.anyMeta } }, context);
			await Published.publish('nested', record.anyMeta, context);
			await Published.publish('array', record.anyMeta.list, context);
			await Published.publish('bytes', Buffer.from([1, 2]), context);
		});
		assert.strictEqual(
			messages.some((message) => containsTracked(message)),
			false
		);
		assert.deepStrictEqual(messages.slice(0, 3).map(plain), [
			plain({ anyMeta: stored() }),
			plain(stored()),
			plain(stored().list),
		]);
		assert.deepStrictEqual(messages[3], Buffer.from([1, 2]));
	});

	it('converts a value of a nested object given to another record without changing the first', async () => {
		const text = new Date(WHEN).toISOString();
		await NestedTable.put('convert', { anyMeta: { when: text, k: 1 }, extraMeta: [{ when: text }] });
		const history = await historyLength('convert');
		await transaction(async (context) => {
			const record = await NestedTable.update('convert', context);
			await NestedTable.put('converted', { typedMeta: record.anyMeta, items: record.extraMeta }, context);
			const spread = { typedMeta: { ...record.anyMeta }, items: [...record.extraMeta] };
			await NestedTable.put('converted-spread', spread, context);
		});
		for (const id of ['converted', 'converted-spread']) {
			const { typedMeta, items } = await NestedTable.get(id);
			assert.deepStrictEqual(plain(typedMeta), plain({ when: new Date(WHEN), k: 1 }), id);
			assert.deepStrictEqual(plain(items), plain([{ when: new Date(WHEN) }]), id);
		}
		assert.strictEqual((await NestedTable.get('convert')).anyMeta.when, text);
		assert.strictEqual(await historyLength('convert'), history);
		await NestedTable.patch('converted', Object.freeze({ typedMeta: { when: text } }));
		assert.deepStrictEqual((await NestedTable.get('converted')).typedMeta.when, new Date(WHEN));
	});

	it('converts stored values in a branch that is rebuilt from its own parts', async () => {
		const text = new Date(WHEN).toISOString();
		const when = new Date(WHEN);
		const child = { name: 'child', type: 'Child', properties: [{ name: 'when', type: 'Date' }] };
		const Rebuilt = table({
			table: 'NestedRebuilt',
			database: 'test_nested_tracked',
			attributes: [
				{ name: 'id', isPrimaryKey: true },
				{
					name: 'items',
					type: 'array',
					elements: { type: 'Item', properties: [{ name: 'when', type: 'Date' }, child] },
				},
				{ name: 'outer', type: 'Outer', properties: [{ name: 'meta', type: 'Meta', properties: [child] }] },
			],
		});
		// a source's record is stored without validation, so its dates can be text
		const item = (name) => ({ name, when: text, child: { when: text } });
		Rebuilt.sourcedFrom({
			get: () => ({ items: [item('a'), item('b'), item('c')], outer: { meta: { child: { when: text } } } }),
		});
		const edit = async (id, change) => {
			await Rebuilt.get(id);
			await waitFor(() => Rebuilt.primaryStore.getEntry(id)?.value, { message: 'the fill to commit' });
			await transaction(async (context) => change(await Rebuilt.update(id, context)));
			return Rebuilt.primaryStore.getEntry(id).value;
		};
		const filtered = await edit('filter', (record) => {
			record.items = record.items.filter((element) => element.name !== 'b');
		});
		const converted = (name) => ({ name, when, child: { when } });
		assert.deepStrictEqual(plain(filtered.items), plain([converted('a'), converted('c')]));
		const element = await edit('element', (record) => {
			const { child } = record.items[0];
			record.items = [{ name: 'a', child, age: 4 }];
		});
		assert.deepStrictEqual(plain(element.items), plain([{ name: 'a', child: { when }, age: 4 }]));
		const nested = await edit('nested', (record) => {
			record.outer.meta = { child: record.outer.meta.child, note: 'x' };
		});
		assert.deepStrictEqual(plain(nested.outer.meta), plain({ child: { when }, note: 'x' }));
	});

	it('gives the source plain data when the instance itself is put', async () => {
		const received = [];
		const Put = table({
			table: 'NestedPut',
			database: 'test_nested_tracked',
			attributes: [{ name: 'id', isPrimaryKey: true }, { name: 'anyMeta' }],
		});
		Put.sourcedFrom({ get: () => ({ anyMeta: stored() }), put: (id, data) => void received.push(data) });
		await Put.get('one');
		await waitFor(() => Put.primaryStore.getEntry('one')?.value, { message: 'the fill to commit' });
		await transaction(async (context) => {
			const record = await Put.update('one', context);
			record.anyMeta = { ...record.anyMeta, note: 'x' };
			await record.put();
		});
		assert.strictEqual(received.length, 1);
		assert.strictEqual(containsTracked(received), false);
		assert.deepStrictEqual(plain(received[0].anyMeta), plain({ ...stored(), note: 'x' }));
	});

	it('applies the rules of a sealed type with a computed attribute to a spread and a delete', async () => {
		const Strict = table({
			table: 'NestedStrict',
			database: 'test_nested_tracked',
			attributes: [
				{ name: 'id', isPrimaryKey: true },
				{
					name: 'box',
					type: 'Box',
					sealed: true,
					properties: [
						{ name: 'width', type: 'Int' },
						{ name: 'label', type: 'String' },
						{ name: 'area', type: 'Int', computed: true },
					],
				},
			],
		});
		const edit = (change) =>
			transaction(async (context) => {
				await change(await Strict.update('one', context), context);
			});
		await Strict.put('one', { box: { width: 2, label: 'a' } });
		await edit((record, context) => {
			assert.deepStrictEqual(Object.keys(record.box), ['width', 'label']);
			record.box = { ...record.box, width: 3 };
			delete record.box.label;
			return Strict.put('two', { box: { ...record.box } }, context);
		});
		for (const id of ['one', 'two']) assert.deepStrictEqual(plain((await Strict.get(id)).box), { width: 3 }, id);
		await assert.rejects(
			edit((record) => (record.box = { ...record.box, other: 1 })),
			/Property other is not allowed/
		);
		await assert.rejects(
			edit((record) => (record.box = { ...record.box, area: 1 })),
			/Computed property box.area may not be directly assigned/
		);
		assert.deepStrictEqual(plain((await Strict.get('one')).box), { width: 3 });
	});

	it('leaves an untouched class field alone when it refers to itself', async () => {
		class Fielded extends NestedTable {
			local = Object.assign({ hits: 0 }, { others: [] });
			constructor(...args) {
				super(...args);
				this.local.self = this.local;
				this.local.others.push(this.local);
			}
		}
		await NestedTable.put('fielded', { title: 't', anyMeta: stored() });
		await transaction(async (context) => {
			const record = await Fielded.update('fielded', context);
			record.anyMeta = { ...record.anyMeta, note: 'x' };
		});
		const saved = await NestedTable.get('fielded');
		assert.deepStrictEqual(plain(saved.anyMeta), plain({ ...stored(), note: 'x' }));
		assert.strictEqual(saved.local, undefined);
	});

	it('copies only a branch of a payload that holds a tracked object', async () => {
		await NestedTable.put('branches', { anyMeta: stored() });
		await transaction(async (context) => {
			const record = await NestedTable.update('branches', context);
			class Part {}
			const untouched = Object.freeze({
				when: new Date(WHEN),
				list: Object.freeze([1, { a: 1 }]),
				part: new Part(),
				bare: Object.assign(Object.create(null), { a: 1 }),
				[Symbol('tag')]: 1,
			});
			assert.strictEqual(plainPayload(untouched), untouched);
			const payload = plainPayload({ untouched, spread: { ...record.anyMeta } });
			assert.strictEqual(payload.untouched, untouched);
			assert.strictEqual(containsTracked(payload), false);
			assert.deepStrictEqual(plain(payload.spread), plain(stored()));

			const cyclic = { branches: [] };
			cyclic.branches.push(cyclic, cyclic, cyclic);
			assert.strictEqual(plainPayload(cyclic), cyclic);
			record.anyMeta.cyclic = cyclic;
			assert.strictEqual(plainPayload(record.anyMeta), record.anyMeta);
			delete record.anyMeta.cyclic;
			class Tags extends Array {
				constructor(items) {
					super();
					this.push(...items);
				}
			}
			assert.deepStrictEqual(plain(plainPayload(new Tags([record.anyMeta.inner, 2]))), plain([stored().inner, 2]));
			let deep = { ...record.anyMeta };
			for (let i = 0; i < 300; i++) deep = { deep };
			assert.strictEqual(containsTracked(plainPayload(deep)), false);
		});
	});

	it('saves an undeclared property once when it holds a spread', async () => {
		await NestedTable.put('own', { extraMeta: stored() });
		const history = await historyLength('own');
		await transaction(async (context) => {
			const record = await NestedTable.update('own', context);
			record.extraMeta = { ...record.extraMeta, note: 'x' };
			await record.save();
			await record.save();
		});
		assert.strictEqual(await historyLength('own'), history + 1);
	});

	describe('an object built directly with new GenericTrackedObject', () => {
		it('enumerates, deletes and collapses without an owner', () => {
			const source = Object.freeze({ a: 1, when: new Date(WHEN), inner: Object.freeze({ x: 1 }) });
			const nested = new GenericTrackedObject(source);
			assert.deepStrictEqual(Object.keys(nested), ['a', 'when', 'inner']);
			({ ...nested }).when.setTime(0);
			assert.strictEqual(source.when.getTime(), WHEN);
			assert.strictEqual(hasChanges(nested), false);
			assert.deepStrictEqual(collapseData(nested), source);
			assert.deepStrictEqual(updateAndFreeze(nested), source);
			delete nested.toString;
			assert.strictEqual(hasChanges(nested), false);
			delete nested.a;
			assert.strictEqual(hasChanges(nested), true);
			const collapsed = collapseData(nested);
			assert.deepStrictEqual(collapsed, { when: source.when, inner: source.inner });
			delete nested.when;
			assert.deepStrictEqual(Object.keys(collapsed), ['when', 'inner'], 'what was collapsed is not edited later');
			const frozen = updateAndFreeze(nested);
			assert.deepStrictEqual(frozen, { inner: { x: 1 } });
			assert.strictEqual(Object.isFrozen(frozen), true);
			assert.deepStrictEqual(JSON.parse(JSON.stringify(nested)), { inner: { x: 1 } });
			assert.deepStrictEqual(Object.keys(source), ['a', 'when', 'inner']);
		});

		it('orders integer keys as a plain object does', () => {
			const nested = new GenericTrackedObject({ b: 1, 2: 'two' });
			nested[1] = 'one';
			nested.a = 2;
			assert.deepStrictEqual(Object.keys(nested), Object.keys({ b: 1, 2: 'two', 1: 'one', a: 2 }));
			assert.deepStrictEqual(Object.keys(new GenericTrackedObject()), []);
		});

		it('covers a class with declared attributes, and leaves a resolved one out of the data', () => {
			class Declared extends GenericTrackedObject {}
			const resolvedFrom = [];
			assignTrackedAccessors(Declared, {
				attributes: [
					{ name: 'a', type: 'Int' },
					{ name: 'missing', type: 'String' },
					{ name: 'total', resolve: (record) => (resolvedFrom.push({ ...record }), record.a + 1) },
				],
			});
			const nested = new Declared({ a: 1, b: 2 });
			assert.strictEqual(nested.total, 2);
			assert.deepStrictEqual(resolvedFrom, [{ a: 1, b: 2 }]);
			assert.deepStrictEqual({ ...nested }, { a: 1, b: 2 });
			assert.strictEqual('missing' in nested, false);
			assert.throws(() => (nested.total = 5), /total is a computed attribute/);
			const names = [];
			for (const name in nested) names.push(name);
			assert.deepStrictEqual(names, ['a', 'b']);
		});

		it('keeps the declared and resolved attributes of the class it extends', () => {
			class Base extends GenericTrackedObject {}
			assignTrackedAccessors(Base, {
				attributes: [
					{ name: 'a', type: 'Int' },
					{ name: 'total', resolve: (record) => record.a + 1 },
				],
			});
			class Extended extends Base {}
			assignTrackedAccessors(Extended, { attributes: [{ name: 'c', type: 'Int' }] });
			const nested = new Extended({ a: 1, total: 9 });
			assert.strictEqual(nested.total, 2, 'a stored value does not hide a resolver');
			assert.strictEqual(nested.getProperty('total'), 2);
			assert.throws(() => (nested.a = 'x'), /a must be an integer/);
			nested.a = 2;
			assert.strictEqual(nested.total, 3);

			class Listing extends GenericTrackedObject {}
			assignTrackedAccessors(Listing, {
				attributes: [{ name: 'size', resolve: (record) => Object.keys(record).length }],
			});
			assert.strictEqual(new Listing({ a: 1, size: 9 }).size, 2);
		});

		it('defines a property only as an assignment would, and refuses to be frozen or cloned', () => {
			const nested = new GenericTrackedObject({ a: 1 });
			for (const descriptor of [
				{ get: () => 1, enumerable: true, configurable: true },
				{ value: 2, enumerable: false },
				{ value: 2, writable: false },
				{ value: 2, configurable: false },
				{ enumerable: false },
			]) {
				assert.throws(() => Object.defineProperty(nested, 'a', descriptor), TypeError);
			}
			assert.throws(() => Object.defineProperty(nested, 'b', { value: 1 }), TypeError);
			assert.strictEqual(hasChanges(nested), false);
			Object.defineProperty(nested, 'a', { value: 2 });
			Object.defineProperty(nested, 'b', { value: 3, writable: true, enumerable: true, configurable: true });
			assert.deepStrictEqual({ ...nested }, { a: 2, b: 3 });
			assert.throws(() => Object.freeze(nested), TypeError);
			assert.throws(() => structuredClone(nested), { name: 'DataCloneError' });
			assert.deepStrictEqual({ ...nested }, { a: 2, b: 3 });
		});

		it('is not edited through an object that inherits from it, which is not mistaken for it', () => {
			const nested = new GenericTrackedObject({ a: 1 });
			const child = Object.create(nested);
			child.a = 2;
			child.b = 3;
			assert.strictEqual(nested.a, 1);
			assert.strictEqual(hasChanges(nested), false);
			const parent = new GenericTrackedObject({ k: 1 });
			parent.child = child;
			assert.throws(() => collapseData(parent), TypeError);
		});

		it('reads a stored key over a method of the same name', () => {
			const source = { toJSON: 'j', getRecord: 'r', set: 's' };
			const nested = new GenericTrackedObject(source);
			assert.deepStrictEqual({ ...nested }, source);
			assert.strictEqual(JSON.stringify(nested), JSON.stringify(source));
			nested.k = 1;
			assert.deepStrictEqual(collapseData(nested), { ...source, k: 1 });
			for (const getChanges of ['c', null]) {
				const shadowed = new GenericTrackedObject({ getChanges });
				shadowed.k = 1;
				assert.deepStrictEqual(updateAndFreeze(shadowed), { getChanges, k: 1 });
			}
			assert.deepStrictEqual(
				{ ...new GenericTrackedObject({ set: undefined, then: undefined }) },
				{
					set: undefined,
					then: undefined,
				}
			);
		});

		it('holds plain data when it is given a spread of another one', () => {
			const inner = { x: 1 };
			const nested = new GenericTrackedObject({ inner });
			const copy = new GenericTrackedObject({ ...nested });
			assert.strictEqual(containsTracked(plainPayload({ copy })), false);
			copy.inner.x = 2;
			assert.strictEqual(nested.inner.x, 1);
		});

		it('lists a symbol key after the others', () => {
			const tag = Symbol('tag');
			const nested = new GenericTrackedObject({ a: 1 });
			nested[tag] = 1;
			nested.b = 2;
			assert.deepStrictEqual(Reflect.ownKeys(nested), ['a', 'b', tag]);
		});
	});
});
