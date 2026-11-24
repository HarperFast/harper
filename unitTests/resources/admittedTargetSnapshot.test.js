'use strict';

const assert = require('node:assert');
const { admittedTargetSnapshot } = require('#src/resources/Resource');
const { RequestTarget } = require('#src/resources/RequestTarget');

const turn = () => new Promise((resolve) => setImmediate(resolve));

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
			() => target('/own', { select: Array.from({ length: 500 }, (_, index) => `attribute_${index}`) }),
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

	it('holds a snapshot only while an admission references it', async () => {
		let snapshot = admittedTargetSnapshot(target('/released', { select: ['a'] }));
		const reference = new WeakRef(snapshot);
		snapshot = undefined;
		for (let attempt = 0; attempt < 5 && reference.deref(); attempt++) {
			await turn();
			global.gc();
		}
		assert.strictEqual(reference.deref(), undefined, 'the cache kept the snapshot alive');
		const replacement = admittedTargetSnapshot(target('/released', { select: ['a'] }));
		assert.deepStrictEqual(replacement.select, ['a']);
		assert.strictEqual(admittedTargetSnapshot(target('/released', { select: ['a'] })), replacement);
	});
});
