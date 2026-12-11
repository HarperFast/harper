// Authorized write cost: run on a base and a candidate build with `npx mocha benchmarks/write-authorization.bench.js`
require('../unitTests/testUtils');
const { setupTestDBPath } = require('../unitTests/testUtils');
const { table } = require('#src/resources/databases');
const { setMainIsWorker } = require('#src/server/threads/manageThreads');

// each serial LMDB write waits for its own commit, so an LMDB run takes BENCH_SCALE=0.1
const SCALE = Number(process.env.BENCH_SCALE ?? 1);
const ROUNDS = 7;
const WRITES = Math.round(4000 * SCALE);
const BATCHES = Math.round(400 * SCALE);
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
		const Narrow = table({ table: 'BenchNarrow', database: 'test', attributes });
		const access = { read: true, insert: true, update: true, delete: false };
		const narrowUser = (grant) => ({
			role: { permission: { test: { tables: { BenchNarrow: { read: true, delete: false, ...grant } } } } },
		});
		const insertOnly = narrowUser({ insert: true, update: false });
		const updateOnly = narrowUser({ insert: false, update: true });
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
		const authorized = (as = user) => ({ user: as, authorize: true });
		const results = {};
		// on a build where a PUT that creates a record needs update, the insert-only role cannot create one
		const insertOnlyCreates = await (async () => Narrow.put('probe', { title: 't' }, authorized(insertOnly)))().then(
			() => true,
			() => false
		);
		const inFlight = (count, write) => (batch) =>
			Promise.all(Array.from({ length: count }, (_, index) => write(batch * count + index)));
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
			if (insertOnlyCreates) {
				await run('creating PUT, insert-only role', WRITES, 1, (index) =>
					Narrow.put(`n-${round}-${index}`, { title: 't' }, authorized(insertOnly))
				);
				await run('creating PUT, insert-only role, 20 in flight', WRITES / 20, 20, (batch) =>
					inFlight(20, (index) => Narrow.put(`f-${round}-${index}`, { title: 't' }, authorized(insertOnly)))(batch)
				);
			} else {
				for (let index = 0; index < WRITES; index++) {
					await Narrow.put(`n-${round}-${index}`, { title: 't' });
					await Narrow.put(`f-${round}-${index}`, { title: 't' });
				}
			}
			// seeded untimed on every build, so this row compares like with like
			for (let index = 0; index < WRITES; index++) await Narrow.put(`m-${round}-${index}`, { title: 't' });
			await run('existing-record PATCH, update-only role', WRITES, 1, (index) =>
				Narrow.patch(`m-${round}-${index}`, { title: 'u' }, authorized(updateOnly))
			);
			await run('creating PUT, 20 in flight', WRITES / 20, 20, (batch) =>
				inFlight(20, (index) => Open.put(`f-${round}-${index}`, { title: 't' }, authorized()))(batch)
			);
			await run('creating PUT, no authorization', WRITES, 1, (index) =>
				Open.put(`u-${round}-${index}`, { title: 't' })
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
			await run('array PUT of new rows, insert-only role, per row', BATCHES, BATCH_SIZE, (batch) =>
				Narrow.put(rows(round, batch, 't'), authorized(insertOnly))
			);
			await run('array PUT, no authorization, per row', BATCHES, BATCH_SIZE, (batch) =>
				Batch.put(rows(round, batch, 'v'))
			);
		}
		const median = (runs) => {
			const kept = runs.slice(1).sort((a, b) => a - b);
			const middle = kept.length >> 1;
			return kept.length % 2 ? kept[middle] : (kept[middle - 1] + kept[middle]) / 2;
		};
		for (const [name, runs] of Object.entries(results)) console.log(`${name}: ${median(runs).toFixed(2)} µs`);
	});
});
