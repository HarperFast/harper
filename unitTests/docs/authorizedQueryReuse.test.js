const assert = require('node:assert');
const { readFileSync } = require('node:fs');
const { resolve } = require('node:path');
const { runInNewContext } = require('node:vm');
const { setupTestDBPath } = require('../testUtils.js');
const { table } = require('#src/resources/databases');
const { getWorkerIndex, setMainIsWorker } = require('#src/server/threads/manageThreads');

const page = readFileSync(resolve(__dirname, '../../docs/reference/resources/resource-api.md'), 'utf8');
const section = page.slice(page.indexOf('### `checkPermission`'), page.indexOf('## RequestTarget'));
const example = section.match(/```javascript\n([\s\S]*?)```/);
assert.ok(example, 'query reuse documents an executable example');
const { CLONE_QUERY } = require('#src/index');
const Query = runInNewContext(`${example[1].replace(/^import .*;\n/m, '')}\nQuery`, { CLONE_QUERY }, { timeout: 1000 });

const database = 'authorized_query_docs';
const user = { role: { permission: { [database]: { tables: { Records: { read: true } } } } } };

describe('documented private-state query admission', function () {
	let Records, previousMainIsWorker;
	before(async function () {
		setupTestDBPath();
		previousMainIsWorker = getWorkerIndex() === 0;
		setMainIsWorker(true);
		Records = table({ database, table: 'Records', attributes: [{ name: 'id', isPrimaryKey: true }] });
		await Records.put('e1', { id: 'e1' });
		await Records.put('e2', { id: 'e2' });
	});
	after(function () {
		if (previousMainIsWorker !== undefined) setMainIsWorker(previousMainIsWorker);
	});

	for (const loadAsInstance of [true, false]) {
		it(`applies the documented restriction to the dispatched query (loadAsInstance=${loadAsInstance})`, async function () {
			class Guarded extends Records {
				static loadAsInstance = loadAsInstance;
				allowRead(user, target, context) {
					target.restrict();
					return super.allowRead(user, target, context);
				}
			}
			const target = new Query();
			for (let read = 0; read < 2; read++) {
				const records = [];
				for await (const record of Guarded.search(target, { user })) records.push(JSON.parse(JSON.stringify(record)));
				assert.deepStrictEqual(records, [{ id: 'e1' }]);
				assert.deepStrictEqual(JSON.parse(JSON.stringify(target.conditions)), []);
			}
		});
	}
});
