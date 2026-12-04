// Seeds the two null-index states builds before harper#3921 could leave behind, by writing the raw
// index directly, and reads back what an index holds.
const assert = require('node:assert');
const { compareKeys } = require('ordered-binary');
const { getIndexedValues } = require('#src/utility/lmdb/commonUtility');

// Every committed [indexValue, primaryKey] pair of an attribute's index, in index order.
function rawIndexEntries(Table, attribute) {
	return Array.from(Table.indices[attribute].getRange({ start: null }), ({ key, value }) => [key, value]);
}

// The entries an index built from the committed primary records holds, in the same order.
function expectedIndexEntries(Table, attribute) {
	const entries = [];
	for (const { key, value: record } of Table.primaryStore.getRange({ start: true })) {
		if (record == null) continue;
		for (const indexValue of getIndexedValues(record[attribute], Table.indices[attribute].indexNulls) ?? [])
			entries.push([indexValue, key]);
	}
	return entries.sort(([keyA, idA], [keyB, idB]) => compareKeys(keyA, keyB) || compareKeys(idA, idB));
}

function rawIndexKeysFor(Table, attribute, id) {
	return rawIndexEntries(Table, attribute)
		.filter(([, primaryKey]) => primaryKey === id)
		.map(([key]) => key);
}

async function committedIndexWrite(Table, attribute, write) {
	const index = Table.indices[attribute];
	await write(index);
	await index.flushed;
}

// A live `{id, a: null}` row whose [null, id] entry is gone.
async function seedMissingNull(Table, id, attribute = 'a') {
	await Table.put({ id, [attribute]: null });
	assert.deepStrictEqual(rawIndexKeysFor(Table, attribute, id), [null], 'premise: a fresh null is indexed');
	await committedIndexWrite(Table, attribute, (index) => index.remove(null, id));
	assert.deepStrictEqual(rawIndexKeysFor(Table, attribute, id), [], 'premise: the null entry was removed');
}

// A phantom [null, id] entry beside a retained tombstone, then a reinsert of `{id, a: value}`.
async function seedPhantomNull(Table, id, value, attribute = 'a') {
	await Table.put({ id, [attribute]: null });
	await Table.delete(id);
	assert.strictEqual(Table.primaryStore.getEntry(id)?.value, null, 'premise: the delete retained a tombstone');
	await committedIndexWrite(Table, attribute, (index) => index.put(null, id));
	await Table.put({ id, [attribute]: value });
	assert.deepStrictEqual(
		rawIndexKeysFor(Table, attribute, id).sort(),
		[null, value].sort(),
		'premise: the reinsert left the phantom null entry beside its own'
	);
}

module.exports = { rawIndexEntries, expectedIndexEntries, rawIndexKeysFor, seedMissingNull, seedPhantomNull };
