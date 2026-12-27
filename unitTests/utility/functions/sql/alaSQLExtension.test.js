'use strict';

const alasql_extension = require('#js/utility/functions/sql/alaSQLExtension');
const assert = require('assert');
const { execFileSync } = require('node:child_process');

const LIBRARY_JSON = {
	library: {
		books: [
			{
				title: 'Structure and Interpretation of Computer Programs',
				authors: ['Abelson', 'Sussman'],
				isbn: '9780262510875',
				price: 38.9,
				copies: 2,
			},
			{
				title: 'The C Programming Language',
				authors: ['Kernighan', 'Richie'],
				isbn: '9780131103627',
				price: 33.59,
				copies: 3,
			},
			{
				title: 'The AWK Programming Language',
				authors: ['Aho', 'Kernighan', 'Weinberger'],
				isbn: '9780201079814',
				copies: 1,
			},
			{
				title: 'Compilers: Principles, Techniques, and Tools',
				authors: ['Aho', 'Lam', 'Sethi', 'Ullman'],
				isbn: '9780201100884',
				price: 23.38,
				copies: 1,
			},
		],
		loans: [
			{
				customer: '10001',
				isbn: '9780262510875',
				return: '2016-12-05',
			},
			{
				customer: '10003',
				isbn: '9780201100884',
				return: '2016-10-22',
			},
			{
				customer: '10003',
				isbn: '9780262510875',
				return: '2016-12-22',
			},
		],
		customers: [
			{
				id: '10001',
				name: 'Joe Doe',
				address: {
					street: '2 Long Road',
					city: 'Winchester',
					postcode: 'SO22 5PU',
				},
			},
			{
				id: '10002',
				name: 'Fred Bloggs',
				address: {
					street: '56 Letsby Avenue',
					city: 'Winchester',
					postcode: 'SO22 4WD',
				},
			},
			{
				id: '10003',
				name: 'Jason Arthur',
				address: {
					street: '1 Preddy Gate',
					city: 'Southampton',
					postcode: 'SO14 0MG',
				},
			},
		],
	},
};

const SEARCH_JSON_ERROR_MSG1 = 'search json expression must be a non-empty string';

describe('test alaSQLExtension module', () => {
	describe('test searchJSON function', () => {
		before(() => {
			alasql_extension.__ala__ = {};
			alasql_extension.__ala__.res = {};
		});

		it('pass no args', () => {
			let error;
			try {
				alasql_extension.searchJSON();
			} catch (e) {
				error = e;
			}

			assert.deepStrictEqual(error, new Error(SEARCH_JSON_ERROR_MSG1));
		});

		it('pass null to first arg', () => {
			let error;
			try {
				alasql_extension.searchJSON(null);
			} catch (e) {
				error = e;
			}

			assert.deepStrictEqual(error, new Error(SEARCH_JSON_ERROR_MSG1));
		});

		it('pass empty string to first arg', () => {
			let error;
			try {
				alasql_extension.searchJSON('');
			} catch (e) {
				error = e;
			}

			assert.deepStrictEqual(error, new Error(SEARCH_JSON_ERROR_MSG1));
		});

		it('pass number to first arg', () => {
			let error;
			try {
				alasql_extension.searchJSON(555);
			} catch (e) {
				error = e;
			}

			assert.deepStrictEqual(error, new Error(SEARCH_JSON_ERROR_MSG1));
		});

		it('pass no value to 2nd arg', () => {
			let error;
			let result;
			try {
				result = alasql_extension.searchJSON('library');
			} catch (e) {
				error = e;
			}

			assert.deepStrictEqual(error, undefined);
			assert.deepStrictEqual(result, undefined);
		});

		it('pass null value to 2nd arg', () => {
			let error;
			let result;
			try {
				result = alasql_extension.searchJSON('library', null);
			} catch (e) {
				error = e;
			}

			assert.deepStrictEqual(error, undefined);
			assert.deepStrictEqual(result, undefined);
		});

		it('pass number to 2nd arg', () => {
			let error;
			let result;
			try {
				result = alasql_extension.searchJSON('library', 22);
			} catch (e) {
				error = e;
			}

			assert.deepStrictEqual(error, undefined);
			assert.deepStrictEqual(result, undefined);
		});

		it('basic test', () => {
			let error;
			let result;

			let expected = {
				title: 'Structure and Interpretation of Computer Programs',
				authors: ['Abelson', 'Sussman'],
				isbn: '9780262510875',
				price: 38.9,
				copies: 2,
			};

			try {
				result = alasql_extension.searchJSON('library.books[0]', LIBRARY_JSON);
			} catch (e) {
				error = e;
			}

			assert.deepStrictEqual(error, undefined);
			assert.deepStrictEqual(result, expected);
		});
	});

	describe('test mathjs aggregates', () => {
		// stage 3 is the final pass: the aggregate is computed over the collected values
		const run = (name, values) => alasql_extension[name](null, values, 3);

		it('computes mad, mean, mode, prod and median', () => {
			assert.strictEqual(run('mad', [0, 3, 6, 9, 12]), 3);
			assert.strictEqual(run('mean', [2, 4, 4, 7]), 4.25);
			assert.deepStrictEqual(run('mode', [1, 2, 2, 3, 3, 3]), [3]);
			assert.strictEqual(run('prod', [2, 4, 4, 7]), 224);
			assert.strictEqual(run('median', [2, 4, 4, 7]), 4);
		});

		it('returns null when no values were collected', () => {
			for (const name of ['mad', 'mean', 'mode', 'prod', 'median']) {
				assert.strictEqual(run(name, []), null);
				assert.strictEqual(run(name, null), null);
			}
		});

		// a fresh process, because another test in this one may have loaded mathjs already
		it('loads mathjs on the first aggregate, not with the module', () => {
			const modulePath = require.resolve('#js/utility/functions/sql/alaSQLExtension');
			const script = `
				const loaded = () => Object.keys(require.cache).some((file) => /[\\\\/]node_modules[\\\\/]mathjs[\\\\/]/.test(file));
				const extension = require(${JSON.stringify(modulePath)});
				const before = loaded();
				const median = extension.median(null, [1, 2, 9], 3);
				process.stdout.write('\\nRESULT ' + JSON.stringify({ before, median, after: loaded() }));
			`;
			const output = execFileSync(process.execPath, ['-e', script], { encoding: 'utf8' });
			const result = JSON.parse(output.slice(output.lastIndexOf('RESULT ') + 7));
			assert.deepStrictEqual(result, { before: false, median: 2, after: true });
		});
	});
});
