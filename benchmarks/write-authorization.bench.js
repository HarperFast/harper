// Authorized write cost: run on a base and a candidate build with `npx mocha benchmarks/write-authorization.bench.js`
require('../unitTests/testUtils');
const { setupTestDBPath } = require('../unitTests/testUtils');
const { table } = require('#src/resources/databases');
const { setMainIsWorker } = require('#src/server/threads/manageThreads');

const ROUNDS = 7;
const WRITES = 4000;
const BATCHES = 400;
const BATCH_SIZE = 20;

describe('authorized write cost', function () {
	this.timeout(0);
	it('measures single-record writes, publish and array PUT', async function () {
		setupTestDBPath();
		setMainIsWorker(true);
		const attributes = [{ name: 'id', isPrimaryKey: true }, { name: 'title' }];
		const Open = table({ table: 'BenchOpen', database: 'test', attributes });
		const Restricted = table({ table: 'BenchRestricted', database: 'test', attributes });
		const Batch = table({ table: 'BenchBatch', database: 'test', attributes });
		const access = { read: true, insert: true, update: true, delete: false };
		const user = {
			role: {
				permission: {
					test: {
						tables: {
							BenchOpen: access,
							BenchBatch: access,
							BenchRestricted: {
								...access,
								attribute_permissions: [
									{ attribute_name: 'id', read: true, insert: true, update: true },
									{ attribute_name: 'title', read: true, insert: true, update: true },
								],
							},
						},
					},
				},
			},
		};
		// the wrapper consumes `authorize`, so every write needs its own context
		const authorized = () => ({ user, authorize: true });
		const results = {};
		async function run(name, count, perOp, write) {
			const start = process.hrtime.bigint();
			for (let index = 0; index < count; index++) await write(index);
			(results[name] ??= []).push(Number(process.hrtime.bigint() - start) / 1000 / count / perOp);
		}
		const rows = (round, batch, title) =>
			Array.from({ length: BATCH_SIZE }, (_, row) => ({ id: `b-${round}-${batch}-${row}`, title }));
		for (let round = 0; round < ROUNDS; round++) {
			await run('creating PUT', WRITES, 1, (index) => Open.put(`c-${round}-${index}`, { title: 't' }, authorized()));
			await run('creating PATCH', WRITES, 1, (index) =>
				Open.patch(`p-${round}-${index}`, { title: 't' }, authorized())
			);
			await run('creating PUT, attribute permissions', WRITES, 1, (index) =>
				Restricted.put(`c-${round}-${index}`, { title: 't' }, authorized())
			);
			await run('existing-record PUT', WRITES, 1, (index) =>
				Open.put(`c-${round}-${index}`, { title: 'u' }, authorized())
			);
			await run('publish to a record', WRITES, 1, (index) =>
				Open.publish(`c-${round}-${index}`, { note: 'n' }, authorized())
			);
			await run('array PUT of new rows, per row', BATCHES, BATCH_SIZE, (batch) =>
				Batch.put(rows(round, batch, 't'), authorized())
			);
			await run('array PUT replacing rows, per row', BATCHES, BATCH_SIZE, (batch) =>
				Batch.put(rows(round, batch, 'u'), authorized())
			);
		}
		// the first round warms up; report the median of the rest
		const median = (runs) => {
			const kept = runs.slice(1).sort((a, b) => a - b);
			const middle = kept.length >> 1;
			return kept.length % 2 ? kept[middle] : (kept[middle - 1] + kept[middle]) / 2;
		};
		for (const [name, runs] of Object.entries(results)) console.log(`${name}: ${median(runs).toFixed(2)} µs`);
	});
});
