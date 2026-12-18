require('../testUtils');
const assert = require('node:assert');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const recordEncoder = require('#src/resources/RecordEncoder');
const table = require('#src/resources/Table');
const auditStore = require('#src/resources/auditStore');

const HEADER = join(__dirname, '../../native/src/compaction/record_filter.h');
// what the header defines for itself; native/test/compaction.test.mts checks these against encoded rows
const LOCAL = new Set([
	'VERSION_LEADING_BYTE',
	'SYMBOL_KEY_LEADING_BYTE',
	'MIN_ROW_SIZE',
	'MAX_REMOVABLE_HEADER_SIZE',
	'EARLIEST_REMOVABLE_VERSION',
	'VERSION_CLOCK_ALLOWANCE_MS',
	'REMOVABLE_FLAGS',
]);

describe("harper.node's copy of the primary-record header constants", function () {
	const source = readFileSync(HEADER, 'utf8');
	const constants = new Map();
	for (const [, name, value] of source.matchAll(/^inline constexpr \w+ (\w+) = ([^;]+);/gm)) constants.set(name, value);

	it('declares every constant in the form this test reads', function () {
		const declared = source.match(/^[^/\n]*\bconstexpr\b/gm) ?? [];
		assert.ok(constants.size > LOCAL.size);
		assert.strictEqual(constants.size, declared.length, 'a constexpr in record_filter.h is not on one inline line');
	});

	it('repeats each constant with the value Harper writes', function () {
		const sources = [recordEncoder, table, auditStore];
		for (const [name, value] of constants) {
			if (LOCAL.has(name)) continue;
			const exported = sources.find((module) => typeof module[name] === 'number');
			assert.ok(exported, `${name} is not exported by RecordEncoder.ts, Table.ts or auditStore.ts`);
			assert.strictEqual(Number(value), exported[name], name);
		}
	});

	it('lists as removable only flags it declares', function () {
		const removable = constants
			.get('REMOVABLE_FLAGS')
			.split('|')
			.map((name) => name.trim());
		assert.ok(removable.length > 0);
		for (const name of removable) {
			assert.ok(constants.has(name) && !LOCAL.has(name), `${name} is not a record flag in record_filter.h`);
		}
	});
});
