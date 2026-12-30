require('../testUtils');
const assert = require('node:assert');
const { existsSync } = require('node:fs');
const { dirname } = require('node:path');
const { setupTestDBPath } = require('../testUtils');
const { waitFor } = require('../waitFor.js');
const {
	adoptIndexBuilds,
	databases,
	resetDatabases,
	setIndexHandoffTimeout,
	table,
} = require('#src/resources/databases');
const env = require('#src/utility/environment/environmentManager');
const { CONFIG_PARAMS } = require('#src/utility/hdbTerms');
const {
	getTransactionQueueDepths,
	settleCommitsStagedBefore,
	trackOutstandingCommit,
} = require('#src/resources/DatabaseTransaction');
const { transaction } = require('#src/resources/transaction');
const manageThreads = require('#src/server/threads/manageThreads');

const {
	DATABASE,
	ROWS,
	COSINE,
	EUCLIDEAN,
	NATIVE,
	rowId,
	vectorOf,
	declare,
	search,
	assertFindsEveryRow,
	populate,
	contentsOf,
	reloadAsDeclaredElsewhere,
	changeWhileHeld,
	conflictCommits,
} = require('./indexHandoffFixture.js');
const { rawIndexEntries, expectedIndexEntries } = require('./nullIndexDamage.js');

describe('an index build that starts from nothing', function () {
	if (process.env.HARPER_STORAGE_ENGINE === 'lmdb') return;
	this.timeout(60000);

	before(() => {
		setupTestDBPath();
		manageThreads.setMainIsWorker(true);
	});

	describe('a thread that only reloads the catalog', () => {
		it('reopens an index whose structural options changed', async () => {
			const Table = await populate('ReloadStructural', COSINE);
			const previous = Table.indices.vec;
			const Reloaded = reloadAsDeclaredElsewhere(Table, EUCLIDEAN);
			assert.notStrictEqual(Reloaded.indices.vec, previous);
			assert.notStrictEqual(Reloaded.indices.vec.customIndex.distance, previous.customIndex.distance);
		});

		it('keeps an index whose search options changed, and searches with the new ones', async () => {
			const Table = await populate('ReloadSearchOnly', { ...COSINE, efConstructionSearch: 70 });
			const previous = Table.indices.vec;
			const customIndex = previous.customIndex;
			let Reloaded = reloadAsDeclaredElsewhere(Table, { ...COSINE, efConstructionSearch: 90, filterExpansion: 5 }, {});
			assert.strictEqual(Reloaded.indices.vec, previous);
			assert.strictEqual(Reloaded.indices.vec.customIndex, customIndex);
			assert.strictEqual(customIndex.efConstructionSearch, 90);
			assert.strictEqual(customIndex.filterExpansion, 5);
			Reloaded = reloadAsDeclaredElsewhere(Table, COSINE, {});
			assert.strictEqual(customIndex.efConstructionSearch, 50, 'a removed option returns to its default');
			assert.strictEqual(customIndex.efSearchConfigured, false);
			await assertFindsEveryRow(Reloaded);
		});

		it('indexes nulls as the rebuilt index does', async () => {
			const declarePlain = (indexNulls) =>
				table({
					table: 'ReloadNulls',
					database: DATABASE,
					attributes: [
						{ name: 'id', isPrimaryKey: true },
						{ name: 'a', indexed: true, indexNulls },
					],
				});
			const Table = declarePlain(false);
			const previous = Table.indices.a;
			assert.strictEqual(previous.indexNulls, false);
			Table.dbisDB.putSync('ReloadNulls/a', { ...Table.dbisDB.getSync('ReloadNulls/a'), indexNulls: true });
			resetDatabases();
			assert.strictEqual(Table.indices.a, previous);
			assert.strictEqual(previous.indexNulls, true);
		});

		// A build that resumes does not scan the rows before its checkpoint again.
		it('indexes a retried write when another thread resumes a build', async () => {
			const Table = await populate('ReloadResumed', COSINE, 5, undefined, false);
			const conflicts = conflictCommits(Table, 'conflicted', 17);
			try {
				const write = Table.put({ id: 'conflicted', vec: vectorOf(900) });
				await waitFor(() => conflicts.count() === 17, 20000, 1);
				reloadAsDeclaredElsewhere(Table, COSINE, {
					indexingPID: process.pid,
					indexingBuildId: '0123456789abcdef',
					lastIndexedKey: rowId(4),
					checkpointCertified: rowId(4),
				});
				await write;
			} finally {
				conflicts.restore();
			}
			assert.notStrictEqual(Table.indices.vec.getSync('conflicted'), undefined);
		});

		it('refuses a write that is retried under options that cannot index its vector, and leaves no trace of it', async () => {
			for (const [phase, build] of Object.entries({ held: undefined, ready: {} })) {
				const Table = await populate(`ReloadRefused${phase}`, COSINE, 5);
				const conflicts = conflictCommits(Table, 'conflicted', 24);
				let Reloaded;
				try {
					const refused = assert.rejects(async () => Table.put({ id: 'conflicted', vec: [1e300, 0, 0, 0] }), {
						statusCode: 400,
					});
					await waitFor(() => conflicts.count() === 17, 20000, 1);
					Reloaded = reloadAsDeclaredElsewhere(Table, NATIVE, build);
					assert.strictEqual(Reloaded.indices.vec.awaitingClear, phase === 'held');
					await refused;
				} finally {
					conflicts.restore();
				}
				assert.equal(await Reloaded.get('conflicted'), null);
				const logged = [];
				for await (const { id } of Reloaded.getHistory()) logged.push(id);
				assert.strictEqual(logged.includes(rowId(4)), true);
				assert.strictEqual(logged.includes('conflicted'), false);
			}
		});

		it('refuses a patch whose vector is first invalid when a retry merges it with another patch', async () => {
			const Table = declare('MergedVector', NATIVE, { computed: { from: ({ x, y }) => x && [x * y, 1, 0, 0] } });
			await Table.put({ id: 'merged', x: 1, y: 1 });
			let finish;
			const patched = transaction(async (context) => {
				await Table.patch('merged', { x: 1e12 }, context);
				await new Promise((resolve) => (finish = resolve));
			});
			await waitFor(() => finish);
			await Promise.all([
				Table.patch('merged', { y: 1e12 }).finally(finish),
				assert.rejects(patched, { statusCode: 400 }),
			]);
			const { x, y } = await Table.get('merged');
			assert.deepStrictEqual([x, y], [1, 1e12]);
		});

		for (const known of [true, false]) {
			it(`waits for a commit made under another name of the database, ${known ? 'also' : 'only'} loaded here`, async () => {
				const name = `ReloadAlias${known}`;
				const alias = 'index_handoff_alias';
				const Table = await populate(name, COSINE, 5);
				const configured = env.get(CONFIG_PARAMS.DATABASES);
				env.setProperty(CONFIG_PARAMS.DATABASES, { [alias]: { path: dirname(Table.primaryStore.rootStore.path) } });
				let conflicts;
				try {
					const Alias = resetDatabases()[alias][name];
					assert.strictEqual(Alias.primaryStore.rootStore, Table.primaryStore.rootStore);
					const key = `${name}/vec`;
					const build = {
						indexingPID: process.pid,
						indexingIncarnation: manageThreads.processIncarnation,
						indexingBuildId: '0123456789abcdef',
					};
					const indexed = { type: 'HNSW', ...EUCLIDEAN };
					Table.dbisDB.putSync(key, { ...Table.dbisDB.getSync(key), indexed, ...build });
					// this thread's own declaration replaces the handle of one name only
					if (known) declare(name, EUCLIDEAN);
					assert.strictEqual(databases[DATABASE][name].indices.vec.buildId === build.indexingBuildId, known);
					assert.notStrictEqual(Alias.indices.vec.buildId, build.indexingBuildId);
					conflicts = conflictCommits(Alias, 'conflicted', 17);
					let written = false;
					const write = Alias.put({ id: 'conflicted', vec: vectorOf(900) }).then(() => (written = true));
					await waitFor(() => conflicts.count() === 17, 20000, 1);
					assert.strictEqual(written, false);
					const schema = known ? DATABASE : 'index_handoff_elsewhere';
					const rootPath = Table.primaryStore.rootStore.path;
					await adoptIndexBuilds({ schema, table: name, rootPath, indexBuilds: { vec: build.indexingBuildId } });
					assert.strictEqual(written, true);
					await write;
				} finally {
					conflicts?.restore();
					env.setProperty(CONFIG_PARAMS.DATABASES, configured);
				}
			});
		}

		it('leaves the contents another thread is about to clear alone', async () => {
			const Table = await populate('ReloadWrites', COSINE);
			const Reloaded = reloadAsDeclaredElsewhere(Table, EUCLIDEAN);
			const before = contentsOf(Reloaded.indices.vec);
			await Reloaded.put({ id: 'new', vec: vectorOf(900) });
			await Reloaded.put({ id: rowId(1), vec: vectorOf(901) });
			await Reloaded.delete(rowId(2));
			assert.deepStrictEqual(contentsOf(Reloaded.indices.vec), before);
		});

		it('keeps a write staged through the previous index out of the store', async () => {
			const Table = await populate('ReloadStaged', COSINE);
			const before = contentsOf(Table.indices.vec);
			let Reloaded;
			await transaction(async (context) => {
				await Table.put({ id: 'staged', vec: vectorOf(900) }, context);
				await Table.put({ id: rowId(1), vec: vectorOf(901) }, context);
				Reloaded = reloadAsDeclaredElsewhere(Table, EUCLIDEAN);
			});
			assert.deepStrictEqual((await Reloaded.get('staged')).vec, vectorOf(900), 'the write itself commits');
			assert.deepStrictEqual(contentsOf(Reloaded.indices.vec), before);
		});
	});

	describe('the declaring thread', () => {
		it('indexes what was written while the index was waiting to be cleared', async () => {
			const Table = await populate('HeldWrites', COSINE);
			let finishStraddling;
			let straddling;
			const Changed = await changeWhileHeld(Table, EUCLIDEAN, async (Held) => {
				const before = contentsOf(Held.indices.vec);
				assert.strictEqual(before.length > ROWS, true);
				await Held.put({ id: 'new', vec: vectorOf(900) });
				await Held.put({ id: rowId(1), vec: vectorOf(901) });
				await Held.delete(rowId(2));
				// its snapshot is older than the clear, and it commits after it
				straddling = transaction(async (context) => {
					await Held.put({ id: 'straddling', vec: vectorOf(902) }, context);
					await new Promise((resolve) => (finishStraddling = resolve));
				});
				await waitFor(() => finishStraddling);
				assert.deepStrictEqual(contentsOf(Held.indices.vec), before);
				await assert.rejects(
					async () => Held.put({ id: 'invalid', vec: [1, NaN, 0, 0] }),
					/non-finite/,
					'a vector the build could not index is refused, not stored'
				);
				for (const vector of [{}, new Set([1]), new DataView(new ArrayBuffer(8))])
					assert.throws(
						() => Held.indices.vec.customIndex.validateWrite('invalid', vector),
						(error) => error.statusCode === 400 && /not an array of numbers/.test(error.message)
					);
				Held.indices.vec.customIndex.validateWrite('no vector', false);
			});
			await waitFor(() => !Changed.indices.vec.awaitingClear, 20000);
			finishStraddling();
			await straddling;
			await Changed.indexingOperation;
			await assertFindsEveryRow(Changed);
			for (const seed of [900, 901, 902]) {
				const [nearest] = await search(Changed, vectorOf(seed), 5);
				assert.strictEqual(nearest, { 900: 'new', 901: rowId(1), 902: 'straddling' }[seed]);
			}
		});

		it('keeps the plain entry of every write that commits on either side of the second clear', async () => {
			const declareTagged = (tag) =>
				table({
					table: 'SecondClear',
					database: DATABASE,
					attributes: [
						{ name: 'id', isPrimaryKey: true },
						{ name: 'tag', type: 'String', ...tag },
					],
				});
			const Table = declareTagged();
			for (let i = 0; i < ROWS; i++) await Table.put({ id: rowId(i), tag: `tag-${i}` });
			const Changed = declareTagged({ indexed: true });
			const { tag } = Changed.indices;
			const clearing = tag.clearAsync ? 'clearAsync' : 'clear';
			const clear = tag[clearing];
			let clears = 0;
			tag[clearing] = async function () {
				if (++clears === 1) return clear.call(this);
				await Changed.put({ id: 'before', tag: 'before' });
				await Changed.put({ id: rowId(1), tag: 'before' });
				let commitStaged;
				const staged = transaction(async (context) => {
					await Changed.put({ id: 'straddling', tag: 'straddling' }, context);
					await Changed.put({ id: rowId(2), tag: 'straddling' }, context);
					await new Promise((resolve) => (commitStaged = resolve));
				});
				await waitFor(() => commitStaged);
				await clear.call(this);
				assert.deepStrictEqual([...tag.getRange({ start: true })], []);
				commitStaged();
				await staged;
				await Changed.put({ id: rowId(3), tag: 'after' });
				await Changed.delete(rowId(4));
			};
			await Changed.indexingOperation;
			assert.strictEqual(clears, 2);
			assert.deepStrictEqual(rawIndexEntries(Changed, 'tag'), expectedIndexEntries(Changed, 'tag'));
		});

		it('removes the native file only once its runner has let go', async () => {
			const Table = await populate('HeldPlane', NATIVE);
			const planePath = Table.indices.vec.customIndex.planeFilePath();
			await waitFor(() => existsSync(planePath), 20000);
			// closes the runner, which owns the lock until then
			const Reloaded = reloadAsDeclaredElsewhere(Table, COSINE);
			assert.ok(existsSync(planePath), 'reloading under the new options removes nothing');
			const Changed = await changeWhileHeld(Reloaded, COSINE, () => {
				assert.ok(existsSync(planePath), 'nor does declaring them while a runner may still flush');
			});
			await Changed.indexingOperation;
			assert.ok(!existsSync(planePath));
			await assertFindsEveryRow(Changed);
		});

		it('leaves a native destination to its runner', async () => {
			const Table = await populate('HeldNative', COSINE);
			const Changed = await changeWhileHeld(Table, NATIVE, async (Held) => {
				await Held.put({ id: 'new', vec: vectorOf(900) });
				await assert.rejects(
					() => search(Held, vectorOf(0)),
					(error) => error.statusCode === 503
				);
			});
			const index = Changed.indices.vec.customIndex;
			await Changed.indexingOperation;
			await assertFindsEveryRow(Changed);
			assert.strictEqual(index, Changed.indices.vec.customIndex);
			assert.deepStrictEqual(await search(Changed, vectorOf(900), 1), ['new']);
		});

		it('lets no query on the replaced handle send a finished native index back to a rebuild', async () => {
			const Table = await populate('RetiredHandle', NATIVE);
			const replaced = Table.indices.vec.customIndex;
			const Changed = declare('RetiredHandle', { ...NATIVE, nativePlaneLayer0Cap: 128 });
			await Changed.indexingOperation;
			await assertFindsEveryRow(Changed);
			const current = Changed.indices.vec.customIndex;
			assert.notStrictEqual(current, replaced);
			const { ownerEpoch } = current.derivedHost.readiness();
			// a query that starts on it only now finds a file of other dimensions
			replaced.plane = undefined;
			const query = () => replaced.search({ target: vectorOf(0), comparator: 'sort' }, {});
			assert.throws(query, (error) => error.statusCode === 503);
			const { state, ownerEpoch: epochAfter } = current.derivedHost.readiness();
			assert.deepStrictEqual([state, epochAfter], ['ready', ownerEpoch]);
			assert.strictEqual((await search(Changed, vectorOf(0))).length, ROWS);
		});

		it('rebuilds a native index whose computation changed', async () => {
			const computed = (version, sign) => ({
				computed: { from: (record) => record.source?.map((component) => component * sign) },
				version,
			});
			const Table = declare('ComputedNative', NATIVE, computed(1, 1));
			for (let i = 0; i < ROWS; i++) await Table.put({ id: rowId(i), source: vectorOf(i) });
			await assertFindsEveryRow(Table);
			const Changed = declare('ComputedNative', NATIVE, computed(2, -1));
			assert.ok(Changed.indexingOperation);
			await Changed.indexingOperation;
			await assertFindsEveryRow(Changed);
			const target = vectorOf(3).map((component) => -component);
			assert.deepStrictEqual(await search(Changed, target, 1), [rowId(3)]);
		});

		it('builds an empty index too, since another thread may be writing the first records', async () => {
			const Table = await populate('HeldEmpty', COSINE, 0);
			const Changed = await changeWhileHeld(Table, EUCLIDEAN, (Held) => Held.put({ id: 'first', vec: vectorOf(1) }));
			await Changed.indexingOperation;
			assert.deepStrictEqual(await search(Changed, vectorOf(1)), ['first']);
		});

		it('fails the build, and clears nothing, when a thread does not let go in time', async () => {
			const Table = await populate('HeldTimeout', COSINE);
			const previous = setIndexHandoffTimeout(300);
			let Changed;
			try {
				Changed = await changeWhileHeld(Table, EUCLIDEAN, async (Held) => {
					const before = contentsOf(Held.indices.vec);
					await Held.indexingOperation;
					assert.deepStrictEqual(contentsOf(Held.indices.vec), before);
				});
			} finally {
				setIndexHandoffTimeout(previous);
			}
			assert.strictEqual(Changed.dbisDB.getSync('HeldTimeout/vec').indexingFailed, true);
			await assert.rejects(
				() => search(Changed, vectorOf(0)),
				(error) => error.statusCode === 503
			);
			const Retried = declare('HeldTimeout', EUCLIDEAN);
			await Retried.indexingOperation;
			await assertFindsEveryRow(Retried);
		});

		it('waits for a write without a log entry that is backing off from a conflict', async () => {
			const Table = await populate('HeldBackoff', COSINE, 5, undefined, false);
			const conflicts = conflictCommits(Table, 'conflicted', 17);
			let Changed;
			try {
				let written = false;
				const write = Table.put({ id: 'conflicted', vec: vectorOf(900) }).then(() => (written = true));
				await waitFor(() => conflicts.count() === 17, 20000, 1);
				assert.strictEqual(written, false, 'the write is still backing off when the build starts');
				assert.strictEqual(getTransactionQueueDepths().writeDepth, 0, 'a backoff is not a queued native commit');
				Changed = declare('HeldBackoff', EUCLIDEAN, undefined, false);
				const index = Changed.indices.vec;
				const { clear } = index;
				let writtenAtClear;
				index.clear = function () {
					writtenAtClear = written;
					return clear.call(this);
				};
				await Changed.indexingOperation;
				assert.strictEqual(writtenAtClear, true, 'the build waited for the write before it cleared the index');
				await write;
			} finally {
				conflicts.restore();
			}
			await assertFindsEveryRow(Changed);
			assert.strictEqual((await search(Changed, vectorOf(900), 5))[0], 'conflicted');
		});

		it('stops feeding an index that a later change has claimed', async () => {
			const Table = await populate('Superseded', COSINE);
			const First = declare('Superseded', EUCLIDEAN);
			const firstIndex = First.indices.vec.customIndex;
			const { index } = firstIndex;
			let fed = 0;
			let fedAfter = 0;
			let Second;
			firstIndex.index = function (...args) {
				if (Second) fedAfter++;
				else if (++fed === 5) {
					const result = index.apply(this, args);
					Second = declare('Superseded', { ...COSINE, M: 8 });
					return result;
				}
				return index.apply(this, args);
			};
			const firstBuild = First.indexingOperation;
			await firstBuild;
			assert.ok(Second, 'the first build fed rows');
			await Second.indexingOperation;
			assert.strictEqual(fedAfter, 0);
			assert.strictEqual(Table.primaryStore, Second.primaryStore);
			await assertFindsEveryRow(Second);
		});
	});

	describe('settleCommitsStagedBefore', () => {
		const settled = async (promise) => {
			let done = false;
			promise.then(() => (done = true));
			for (let i = 0; i < 5; i++) await new Promise(setImmediate);
			return done;
		};

		it('waits for a conflict retry as part of the commit it retries', async () => {
			const { primaryStore } = await populate('Settle', COSINE, 0);
			const { rootStore } = primaryStore;
			const track = (nativeTransaction) => {
				let settle;
				trackOutstandingCommit(
					new Promise((resolve) => (settle = resolve)),
					primaryStore,
					undefined,
					nativeTransaction
				);
				return settle;
			};
			const settleLater = track({ indexEpoch: 1000 });
			assert.strictEqual(await settled(settleCommitsStagedBefore(rootStore, 1000)), true, 'staged since the change');
			const staged = { indexEpoch: 999 };
			const settleFirst = track(staged);
			const waiting = settleCommitsStagedBefore(rootStore, 1000);
			assert.strictEqual(await settled(waiting), false);
			const settleRetry = track(staged);
			settleFirst();
			assert.strictEqual(await settled(waiting), false, 'the retry is still outstanding');
			staged.indexEpoch = 1000;
			settleRetry();
			await waiting;
			settleLater();
		});
	});
});
