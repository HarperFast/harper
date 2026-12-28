'use strict';

const { table } = require('#src/resources/databases');

const STORE_CALLS = [
	'put',
	'putSync',
	'get',
	'getSync',
	'getEntry',
	'getBinary',
	'getBinaryFast',
	'getRange',
	'getKeys',
	'getValues',
	'getMany',
	'doesExist',
	'remove',
	'removeSync',
	'clear',
	'clearSync',
	'transaction',
];

/** `system.hdb_raw_analytics` as releases before 5.5 declared it, where they stored every report. */
function storedReportsTable() {
	return table({
		table: 'hdb_raw_analytics',
		database: 'system',
		audit: false,
		trackDeletes: false,
		attributes: [{ name: 'id', isPrimaryKey: true }, { name: 'action' }, { name: 'metrics' }],
	});
}

/** Records every call of a store method that writes or reads a record, until `restore()`. */
function watchStore(store) {
	const calls = [];
	const wrapped = [];
	for (const name of STORE_CALLS) {
		const original = store[name];
		if (typeof original !== 'function') continue;
		wrapped.push(name);
		store[name] = function (...args) {
			calls.push(name);
			return original.apply(this, args);
		};
	}
	return {
		calls,
		restore() {
			for (const name of wrapped) delete store[name];
		},
	};
}

module.exports = { storedReportsTable, watchStore };
