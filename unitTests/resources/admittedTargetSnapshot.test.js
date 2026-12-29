'use strict';

const assert = require('node:assert');
const { admittedTargetSnapshot, admissionKey, cloneRequestTarget } = require('#src/resources/Resource');
const { RequestTarget } = require('#src/resources/RequestTarget');

function target(path, properties = {}) {
	return Object.assign(new RequestTarget(path), properties);
}

describe('admittedTargetSnapshot', () => {
	it('shares one frozen snapshot between admissions with the same target', () => {
		const first = admittedTargetSnapshot(target('/topic', { select: ['a', 'b'], conditions: [{ attribute: 'a' }] }));
		const second = admittedTargetSnapshot(target('/topic', { select: ['a', 'b'], conditions: [{ attribute: 'a' }] }));
		assert.strictEqual(first, second);
		assert.ok(first instanceof RequestTarget);
		assert.strictEqual(first.id, 'topic');
		assert.deepStrictEqual(first.select, ['a', 'b']);
		assert.ok(Object.isFrozen(first) && Object.isFrozen(first.select) && Object.isFrozen(first.conditions[0]));
	});

	it('freezes a snapshot when a second admission shares it, not when a target is admitted once', () => {
		const first = admittedTargetSnapshot(target('/once', { select: ['a', 'b'], conditions: [{ attribute: 'a' }] }));
		assert.ok(!Object.isFrozen(first) && !Object.isFrozen(first.select));
		assert.throws(() => first.set('a', '1'), TypeError);
		assert.strictEqual(
			admittedTargetSnapshot(target('/once', { select: ['a', 'b'], conditions: [{ attribute: 'a' }] })),
			first
		);
		assert.ok(Object.isFrozen(first) && Object.isFrozen(first.select) && Object.isFrozen(first.conditions[0]));
	});

	it('shares the select a role with attribute permissions writes', () => {
		const select = () => Array.from({ length: 100 }, (_, index) => `readable_attribute_${index}`);
		const first = admittedTargetSnapshot(target('/narrowed', { select: select() }));
		assert.strictEqual(admittedTargetSnapshot(target('/narrowed', { select: select() })), first);
	});

	it('refuses writes through URLSearchParams methods, which freezing does not reach', () => {
		const snapshot = admittedTargetSnapshot(target('/searched?a=1'));
		for (const write of [() => snapshot.set('a', '2'), () => snapshot.append('b', '1'), () => snapshot.delete('a')])
			assert.throws(write, TypeError);
		assert.strictEqual(snapshot.get('a'), '1');
		const copy = cloneRequestTarget(snapshot);
		copy.set('a', '2');
		assert.strictEqual(copy.get('a'), '2');
		assert.strictEqual(admittedTargetSnapshot(target('/searched?a=1')).get('a'), '1');
		const routed = admittedTargetSnapshot(target('/cards/v', { set: 'v' }));
		assert.strictEqual(routed.set, 'v');
		assert.strictEqual(cloneRequestTarget(routed).set, 'v');
	});

	it('compares a role select by its names, however long, rather than keying it', () => {
		const names = (count, prefix = 'attribute') => Array.from({ length: count }, (_, index) => `${prefix}_${index}`);
		const first = admittedTargetSnapshot(target('/names', { select: names(500) }));
		assert.strictEqual(admittedTargetSnapshot(target('/names', { select: names(500) })), first);
		assert.ok(Object.isFrozen(first.select));
		const fewer = admittedTargetSnapshot(target('/names', { select: names(499) }));
		const other = admittedTargetSnapshot(target('/names', { select: names(500, 'other') }));
		assert.notStrictEqual(fewer, first);
		assert.notStrictEqual(other, first);
		assert.notStrictEqual(admittedTargetSnapshot(target('/names')), first, 'no select is not the same target');
		// a relationship's select carries its name, so it is keyed in full and compared by key
		const related = () => target('/names', { select: Object.assign(['name'], { name: 'brand' }) });
		assert.strictEqual(admittedTargetSnapshot(related()), admittedTargetSnapshot(related()));
		assert.notStrictEqual(
			admittedTargetSnapshot(related()),
			admittedTargetSnapshot(target('/names', { select: ['name'] }))
		);
		// a select also stored under another property is an alias the copy keeps, so it is not shared
		const aliasNames = names(3);
		const aliased = admittedTargetSnapshot(target('/names-alias', { select: aliasNames, extra: aliasNames }));
		const unaliased = admittedTargetSnapshot(target('/names-alias', { select: names(3), extra: names(3) }));
		assert.notStrictEqual(unaliased, aliased);
		assert.ok(!Object.isFrozen(aliased));
		// still shared with the other roles' selects on the same target
		assert.strictEqual(admittedTargetSnapshot(target('/names', { select: names(499) })), fewer);
		assert.strictEqual(admittedTargetSnapshot(target('/names', { select: names(500) })), first);
		// a name hidden from enumeration, with another property in its place, is not a name list
		const shaped = Object.assign(['a', 'b'], { name: 'brand' });
		Object.defineProperty(shaped, 0, { enumerable: false });
		admittedTargetSnapshot(target('/names-shaped', { select: ['a', 'b'] }));
		const plainNames = admittedTargetSnapshot(target('/names-shaped', { select: ['a', 'b'] }));
		assert.notStrictEqual(admittedTargetSnapshot(target('/names-shaped', { select: shaped })), plainNames);
	});

	it('does not share the caller’s objects, or freeze them', () => {
		const select = ['a'];
		const query = target('/unshared', { select });
		const snapshot = admittedTargetSnapshot(query);
		assert.notStrictEqual(snapshot, query);
		assert.notStrictEqual(snapshot.select, select);
		assert.ok(!Object.isFrozen(query) && !Object.isFrozen(select));
		select.push('b');
		assert.deepStrictEqual(snapshot.select, ['a']);
	});

	it('ignores checkPermission, which every recheck sets on its own clone', () => {
		const first = admittedTargetSnapshot(target('/permission', { checkPermission: { super_user: true } }));
		const second = admittedTargetSnapshot(target('/permission', { checkPermission: false }));
		assert.strictEqual(first, second);
		assert.ok(!Object.hasOwn(first, 'checkPermission'));
	});

	it('distinguishes targets the copy would distinguish', () => {
		const variants = [
			target('/distinct'),
			target('/distinct?a=1'),
			target('/distinct?a=2'),
			target('/distinct', { limit: 1 }),
			target('/distinct', { limit: '1' }),
			target('/distinct', { limit: 1n }),
			target('/distinct', { limit: true }),
			target('/distinct', { limit: null }),
			target('/distinct', { limit: undefined }),
			target('/distinct', { limit: 0 }),
			target('/distinct', { limit: -0 }),
			target('/distinct', { limit: [] }),
			target('/distinct', { limit: {} }),
			target('/distinct', { limit: Object.create(null) }),
			target('/distinct', { limit: [1, 2] }),
			target('/distinct', { limit: [[1], 2] }),
			target('/distinct', { limit: [1, [2]] }),
			target('/distinct', { limit: { a: 1, b: 2 } }),
			// the same properties in another order may be read in another order
			target('/distinct', { limit: { b: 2, a: 1 } }),
			// separators inside strings and names must not merge two keys
			target('/distinct', { limit: { 'a":n1,"b': 2 } }),
			target('/distinct', { limit: { a: 1, b: 2 }, offset: 1 }),
			target('/distinct', { limit: { a: '1,"b":n2' } }),
			target('/distinct', { limit: { a: '1', b: 2 } }),
		];
		const snapshots = new Set(variants.map(admittedTargetSnapshot));
		assert.strictEqual(snapshots.size, variants.length);
		assert.ok(Object.is(admittedTargetSnapshot(target('/distinct', { limit: -0 })).limit, -0));
	});

	it('gives a target holding a reference-identity value a clone of its own', () => {
		const rowFilter = () => true;
		class Marker {}
		const shared = { a: 1 };
		const cyclic = { a: 1 };
		cyclic.self = cyclic;
		const unkeyable = [
			() => target('/own', { rowFilter }),
			() => target('/own', { limit: new Marker() }),
			() => target('/own', { limit: new Date(0) }),
			() => target('/own', { limit: Symbol.for('own') }),
			() => target('/own', { limit: shared, offset: shared }),
			() => target('/own', { limit: cyclic }),
			// an own __proto__ becomes the copy's prototype, which freezing the copy would not reach
			() => target('/own', { conditions: [JSON.parse('{"__proto__": {"attribute": "a"}}')] }),
			() =>
				target('/own', {
					conditions: Object.defineProperty([{ attribute: 'a' }], '__proto__', { value: {}, enumerable: true }),
				}),
			() => target('/own', { limit: Array.from({ length: 2000 }, (_, index) => index) }),
		];
		for (const make of unkeyable) {
			const first = admittedTargetSnapshot(make());
			const second = admittedTargetSnapshot(make());
			assert.notStrictEqual(first, second, `${make} was shared`);
			assert.ok(!Object.isFrozen(first), 'an unshared clone is not frozen, as before');
		}
		assert.strictEqual(admittedTargetSnapshot(target('/own', { rowFilter })).rowFilter, rowFilter);
		const aliased = admittedTargetSnapshot(target('/own', { limit: shared, offset: shared }));
		assert.strictEqual(aliased.limit, aliased.offset, 'the copy keeps the alias');
	});

	it('gives an oversized, deeply nested, resumed or string-conditioned target a clone of its own, without throwing', () => {
		let nested = {};
		for (let depth = 0; depth < 2000; depth++) nested = { a: nested };
		const unshareable = [
			() => target('/large', { limit: 'x'.repeat(100_000) }),
			() => target('/large', { ['k'.repeat(100_000)]: 1 }),
			() => target(`/large?a=${'x'.repeat(100_000)}`),
			() => target('/large', { conditions: nested }),
			// someRelationshipPath replaces it with an array, which a frozen snapshot would refuse
			() => target('/large', { conditions: 'abc' }),
			() => target('/resumed', { startTime: 1 }),
			() => target('/resumed', { resume: { key: 1 } }),
		];
		for (const make of unshareable) {
			const first = admittedTargetSnapshot(make());
			assert.notStrictEqual(admittedTargetSnapshot(make()), first);
			assert.ok(!Object.isFrozen(first));
		}
	});

	it('gives two targets one key only when cloneRequestTarget copies them alike', () => {
		const tagged = Symbol('tag');
		const nearMisses = [
			[target('/pair?a=1'), target('/pair?a=2')],
			[target('/pair'), Object.assign(target('/pair'), { [tagged]: 1 })],
			[target('/pair'), Object.defineProperty(target('/pair'), 'hidden', { value: 1, enumerable: false })],
			[target('/pair', { sparse: new Array(3) }), target('/pair', { sparse: [] })],
			[target('/pair', { list: [1] }), target('/pair', { list: Object.assign([1], { extra: true }) })],
			[target('/pair', { list: [1, 2] }), target('/pair', { list: { 0: 1, 1: 2 } })],
			[target('/pair', { bare: {} }), target('/pair', { bare: Object.create(null) })],
			[target('/pair', { value: 0 }), target('/pair', { value: -0 })],
			[target('/pair', { value: 1 }), target('/pair', { value: 1n })],
			[target('/pair', { value: NaN }), target('/pair', { value: NaN })],
			[target('/pair', { value: undefined }), target('/pair')],
			[target('/pair', { a: 1, b: 2 }), target('/pair', { b: 2, a: 1 })],
			[target('/pair', { a: 'x,"b":n1' }), target('/pair', { a: 'x', b: 1 })],
			[target('/pair', { checkPermission: true }), target('/pair')],
			[target('/pair/'), target('/pair')],
			[target('/pair'), Object.assign(Object.create(null), { id: 'pair' })],
			[
				target('/pair', { select: ['a'] }),
				target('/pair', { select: Object.defineProperty(['b'], 'toJSON', { value: () => ['a'] }) }),
			],
			// a relationship's select is a list of names that also carries the relationship's name
			[
				target('/pair', { select: ['id', ['name']] }),
				target('/pair', { select: ['id', Object.assign(['name'], { name: 'brand' })] }),
			],
			[
				target('/pair', { select: ['id', Object.assign(['name'], { name: 'brand' })] }),
				target('/pair', { select: ['id', Object.assign(['name'], { name: 'owner' })] }),
			],
		];
		let shared = 0;
		for (const [first, second] of nearMisses) {
			const keys = [admissionKey(first), admissionKey(second)];
			assert.ok(keys[0] !== undefined && keys[1] !== undefined, `${keys} should both be keyed`);
			if (keys[0] !== keys[1]) continue;
			shared++;
			const copies = [cloneRequestTarget(first), cloneRequestTarget(second)];
			assert.deepStrictEqual(copies[0], copies[1], `one key, ${keys[0]}, for two different copies`);
			assert.strictEqual(copies[0].toString(), copies[1].toString());
		}
		// symbol and non-enumerable properties, NaN and checkPermission are not copied apart
		assert.strictEqual(shared, 4);
	});

	it('never shares a snapshot whose own key differs from the key it was looked up by', () => {
		const getterTarget = (path, name, values) => {
			let reads = 0;
			const source = target(path);
			Object.defineProperty(source, name, {
				enumerable: true,
				get: () => values[Math.min(reads++, values.length - 1)],
			});
			return source;
		};
		// a select that changes between reads never gets the snapshot stored for another select
		const shared = admittedTargetSnapshot(target('/getter', { select: ['a'] }));
		assert.notStrictEqual(admittedTargetSnapshot(getterTarget('/getter', 'select', [['b'], ['a']])), shared);
		// conditions that change between reads: a target holding the other value never gets that copy
		const fromConditions = admittedTargetSnapshot(
			getterTarget('/getter-conditions', 'conditions', [[{ attribute: 'x', value: 1 }], [{ attribute: 'x', value: 2 }]])
		);
		assert.strictEqual(fromConditions.conditions[0].value, 2);
		const conditionsOne = () => target('/getter-conditions', { conditions: [{ attribute: 'x', value: 1 }] });
		const first = admittedTargetSnapshot(conditionsOne());
		assert.notStrictEqual(first, fromConditions, 'a target with value 1 never gets the copy holding value 2');
		assert.strictEqual(first.conditions[0].value, 1);
		assert.ok(!Object.isFrozen(fromConditions));
		assert.strictEqual(admittedTargetSnapshot(conditionsOne()), first);
		assert.ok(Object.isFrozen(first));
		// keyed as one value and copied as another: stored under the key for the first, which its first share checks
		const extraGetter = getterTarget('/getter-extra', 'extra', ['keyed', 'copied']);
		const fromExtra = admittedTargetSnapshot(extraGetter);
		assert.strictEqual(fromExtra.extra, 'copied');
		const keyed = () => target('/getter-extra', { extra: 'keyed' });
		const verified = admittedTargetSnapshot(keyed());
		assert.notStrictEqual(verified, fromExtra, 'a copy whose own key differs is dropped, not shared');
		assert.ok(!Object.isFrozen(fromExtra));
		assert.strictEqual(admittedTargetSnapshot(keyed()), verified);
		// a select read as names, then as null by the copy: not cached, so later subscribes to the topic still work
		const nullSelect = getterTarget('/getter-null', 'select', [['a'], null]);
		assert.strictEqual(admittedTargetSnapshot(nullSelect).select, null);
		const named = () => target('/getter-null', { select: ['a'] });
		const firstNamed = admittedTargetSnapshot(named());
		assert.strictEqual(admittedTargetSnapshot(named()), firstNamed);
		// a select read once: an incoming target whose select aliases another property is refused on a hit too, even when
		// a later read of its select returns another array
		const aliasTarget = () => target('/getter-alias', { select: ['a'], extra: ['a'] });
		admittedTargetSnapshot(aliasTarget());
		const verifiedAlias = admittedTargetSnapshot(aliasTarget());
		assert.ok(Object.isFrozen(verifiedAlias));
		// the same property order as the cached target, so only the alias tells them apart
		const array = ['a'];
		const reads = [array, ['a']];
		const aliased = target('/getter-alias');
		Object.defineProperty(aliased, 'select', { enumerable: true, get: () => reads.shift() ?? array });
		aliased.extra = array;
		assert.notStrictEqual(admittedTargetSnapshot(aliased), verifiedAlias);
		// a resumed position or string conditions appearing only on the walk's read are still refused a key
		assert.strictEqual(admissionKey(getterTarget('/getter-resume', 'startTime', [undefined, 5])), undefined);
		assert.strictEqual(
			admissionKey(getterTarget('/getter-string', 'conditions', [[{ attribute: 'x', value: 1 }], 'abc'])),
			undefined
		);
	});

	it('copies a shared target as cloneRequestTarget would', () => {
		const fixtures = [
			target('/copy?a=1&b=2'),
			target('/copy/', { select: ['a', { name: 'b', select: ['c'] }] }),
			target('/copy', {
				conditions: [
					{ attribute: 'a', value: -0 },
					{ attribute: 'b', value: 1n },
				],
			}),
			target('/copy', {
				sparse: Object.assign(new Array(3), { 0: 1, 2: 3 }),
				keyed: Object.assign([1], { extra: true }),
			}),
			target('/copy', { sort: { attribute: 'a', next: { attribute: 'b', descending: true } } }),
			target('/copy', { bare: Object.assign(Object.create(null), { a: null, b: undefined }) }),
		];
		for (const fixture of fixtures) {
			const snapshot = admittedTargetSnapshot(fixture);
			assert.strictEqual(admittedTargetSnapshot(fixture), snapshot, 'the fixture should be shareable');
			assert.ok(Object.isFrozen(snapshot));
			assert.deepStrictEqual(cloneRequestTarget(snapshot), cloneRequestTarget(fixture));
			assert.strictEqual(snapshot.toString(), cloneRequestTarget(fixture).toString());
		}
		// a query that is not a RequestTarget is never shared, but it is still copied alike
		const plain = () => Object.assign(Object.create(null), { id: 'plain', select: ['a'] });
		const first = admittedTargetSnapshot(plain());
		assert.notStrictEqual(admittedTargetSnapshot(plain()), first);
		assert.deepStrictEqual(cloneRequestTarget(first), cloneRequestTarget(plain()));
	});

	it('does not share a first copy whose select its holder replaced before the first share', () => {
		const narrowed = () => target('/replaced', { select: ['a', 'b'] });
		const first = admittedTargetSnapshot(narrowed());
		first.select = ['a', 'b', 'secret'];
		const second = admittedTargetSnapshot(narrowed());
		assert.notStrictEqual(second, first);
		assert.deepStrictEqual(second.select, ['a', 'b']);
		assert.ok(!Object.isFrozen(first));
	});

	it('shares a target with a few conditions of its own, but not one whose query costs more to key than to copy', () => {
		const condition = (index) => ({ attribute: `field_${index}`, comparator: 'equals', value: `value-${index}` });
		const narrowed = (count) => () =>
			target('/conditioned', { select: ['a', 'b'], conditions: Array.from({ length: count }, (_, i) => condition(i)) });
		for (const [count, shared] of [
			[2, true],
			[10, false],
		]) {
			const admit = narrowed(count);
			admittedTargetSnapshot(admit());
			const second = admittedTargetSnapshot(admit());
			assert.strictEqual(admittedTargetSnapshot(admit()) === second, shared, `${count} conditions`);
		}
	});

	it('keeps only the most recently admitted targets', () => {
		const hot = admittedTargetSnapshot(target('/hot'));
		const first = admittedTargetSnapshot(target('/cold-0'));
		for (let index = 1; index < 1100; index++) {
			admittedTargetSnapshot(target(`/cold-${index}`));
			if (index % 500 === 0) assert.strictEqual(admittedTargetSnapshot(target('/hot')), hot);
		}
		assert.strictEqual(admittedTargetSnapshot(target('/hot')), hot);
		const readmitted = admittedTargetSnapshot(target('/cold-0'));
		assert.notStrictEqual(readmitted, first, 'an evicted target gets a new snapshot');
		assert.deepStrictEqual(readmitted, first);
	});
});
