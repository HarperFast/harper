require('../testUtils');
const { expectHeaderlessValues } = require('../recordHeaderCheck');
const assert = require('node:assert');
const { randomBytes } = require('node:crypto');
const { copyFileSync, statSync, truncateSync, unlinkSync, writeFileSync } = require('node:fs');
const { join, sep } = require('node:path');
const { RocksDatabase } = require('@harperfast/rocksdb-js');
const { setupTestDBPath } = require('../testUtils');
const { table } = require('#src/resources/databases');
const { setMainIsWorker } = require('#src/server/threads/manageThreads');
const {
	assessBlobReferences,
	BULK_SCAN_READAHEAD_BYTES,
	classifyRestoredBlobFile,
	createCaptureMarker,
	databasePaths,
	getBlobPathsForDatabaseName,
	getFilePathForBlob,
	highestAuditedBlobFileId,
	readBlobFileIdFloor,
} = require('#src/resources/blob');
const { waitFor } = require('../waitFor.js');
const env = require('#src/utility/environment/environmentManager');
const { CONFIG_PARAMS } = require('#src/utility/hdbTerms');

const isLMDB = process.env.HARPER_STORAGE_ENGINE === 'lmdb';
const DATABASE = 'blobassess';

describe('restored blob assessment', function () {
	let tableCount = 0;

	before(function () {
		setupTestDBPath();
		setMainIsWorker(true);
	});

	function newTable() {
		const name = `Assess${++tableCount}`;
		return {
			name,
			Table: table({
				table: name,
				database: DATABASE,
				attributes: [
					{ name: 'id', isPrimaryKey: true },
					{ name: 'blob', type: 'Blob' },
				],
			}),
		};
	}

	async function putBlob(Table, id, body = randomBytes(20000), options) {
		const blob = await createBlob(body, options);
		await Table.put({ id, blob });
		const path = getFilePathForBlob(blob);
		await waitFor(async () => (await classifyRestoredBlobFile(path)) === 'complete', {
			message: `blob file of record ${id} never became complete`,
		});
		return path;
	}

	describe('a blob stored under a blob path this instance no longer has', function () {
		it('is refused by name, where the path used to be joined from undefined', async function () {
			const { name, Table } = newTable();
			const blob = await createBlob(randomBytes(20000));
			await Table.put({ id: 1, blob });
			const path = getFilePathForBlob(blob);
			const resolved = [...databasePaths];
			assert.ok(resolved.length > 0, 'precondition: the blob roots are resolved');
			for (const [store] of resolved) databasePaths.set(store, []);
			try {
				assert.throws(
					() => getFilePathForBlob(blob),
					(error) =>
						!(error instanceof TypeError) &&
						error.statusCode === 500 &&
						/is stored under blob path index 0, but database 'blobassess' has 0 blob path\(s\)/.test(error.message)
				);
				await assert.rejects(
					assessBlobReferences({ [name]: Table }),
					/Could not read record 1 of table \w+ \(id 1\) while checking its blob references: Blob \w+ is stored under blob path index 0/
				);
			} finally {
				for (const [store, paths] of resolved) databasePaths.set(store, paths);
			}
			assert.strictEqual(getFilePathForBlob(blob), path);
		});

		it('names a BigInt-keyed record in the proof error instead of failing to format its key', async function () {
			const { name, Table } = newTable();
			await Table.put({ id: 12345678901234567890n, blob: await createBlob(randomBytes(20000)) });
			const resolved = [...databasePaths];
			for (const [store] of resolved) databasePaths.set(store, []);
			try {
				await assert.rejects(
					assessBlobReferences({ [name]: Table }),
					/Could not read record 1 of table \w+ \(id 12345678901234567890n\) while checking its blob references: Blob \w+ is stored under blob path index 0/
				);
			} finally {
				for (const [store, paths] of resolved) databasePaths.set(store, paths);
			}
		});
	});

	describe('storage.blobPaths given as one path', function () {
		it('is one blob root, as a list of one is', function () {
			const configured = env.get(CONFIG_PARAMS.STORAGE_BLOBPATHS);
			const path = join(sep, 'srv', 'blobs');
			try {
				env.setProperty(CONFIG_PARAMS.STORAGE_BLOBPATHS, path);
				assert.deepStrictEqual(getBlobPathsForDatabaseName('data'), [join(path, 'data')]);
				env.setProperty(CONFIG_PARAMS.STORAGE_BLOBPATHS, [path]);
				assert.deepStrictEqual(getBlobPathsForDatabaseName('data'), [join(path, 'data')]);
			} finally {
				env.setProperty(CONFIG_PARAMS.STORAGE_BLOBPATHS, configured);
			}
		});
	});

	describe('classifyRestoredBlobFile', function () {
		it('tells a whole file from a capture marker, a missing file and a truncated one', async function () {
			const { Table } = newTable();
			const whole = await putBlob(Table, 1);
			assert.strictEqual(await classifyRestoredBlobFile(whole), 'complete');

			const marker = await putBlob(Table, 2);
			writeFileSync(marker, createCaptureMarker('pending', 'still being written when captured'));
			assert.strictEqual(await classifyRestoredBlobFile(marker), 'marker');

			const missing = await putBlob(Table, 3);
			unlinkSync(missing);
			assert.strictEqual(await classifyRestoredBlobFile(missing), 'missing');

			const truncated = await putBlob(Table, 4);
			truncateSync(truncated, statSync(truncated).size - 100);
			assert.strictEqual(await classifyRestoredBlobFile(truncated), 'incomplete');
		});

		it('inflates a compressed file to decide whether it is whole', async function () {
			const { Table } = newTable();
			const path = await putBlob(Table, 1, Buffer.alloc(20000, 'a'), { compress: true });
			assert.ok(statSync(path).size < 20000, 'precondition: the body is stored compressed');
			assert.strictEqual(await classifyRestoredBlobFile(path), 'complete');
			truncateSync(path, statSync(path).size - 5);
			assert.strictEqual(await classifyRestoredBlobFile(path), 'incomplete');
		});
	});

	describe('classifyRestoredBlobFile against the descriptor size', function () {
		it('checks a self-consistent file against the size the record declares', async function () {
			const { Table } = newTable();
			const path = await putBlob(Table, 1, randomBytes(20000));
			assert.strictEqual(await classifyRestoredBlobFile(path), 'complete');
			assert.strictEqual(await classifyRestoredBlobFile(path, 20000), 'complete');
			assert.strictEqual(await classifyRestoredBlobFile(path, 20100), 'incomplete');
		});

		it('fails a record whose blob file is whole but is not the size the record declares', async function () {
			const { name, Table } = newTable();
			const path = await putBlob(Table, 'swapped', randomBytes(20000));
			const shorter = await putBlob(Table, 'other', randomBytes(12000));
			copyFileSync(shorter, path);
			assert.strictEqual(await classifyRestoredBlobFile(path), 'complete', 'precondition: the file is self-consistent');
			const assessment = await assessBlobReferences({ [name]: Table });
			assert.strictEqual(assessment.blobIntegrity, 'failed');
			assert.deepStrictEqual(assessment.failures, [{ table: name, id: 'swapped', state: 'incomplete' }]);
		});
	});

	describe('assessBlobReferences', function () {
		it('reports verified when every referenced file is whole, counting every record scanned', async function () {
			const { name, Table } = newTable();
			const paths = [await putBlob(Table, 1), await putBlob(Table, 2)];
			await Table.put({ id: 3 });
			const assessment = await assessBlobReferences({ [name]: Table });
			// a file id up to nine hex digits is laid out as <3>/<3>/<3> under its root
			const fileIdOf = (path) =>
				parseInt(
					path
						.split(sep)
						.slice(-3)
						.map((segment) => segment.padStart(3, '0'))
						.join(''),
					16
				);
			assert.deepStrictEqual(assessment, {
				blobIntegrity: 'verified',
				recordsScanned: { [name]: 3 },
				references: 2,
				markers: 0,
				failures: [],
				highestFileId: Math.max(...paths.map(fileIdOf)),
			});
		});

		it('reads each primary store with a bulk read-ahead', async function () {
			const { name, Table } = newTable();
			await Table.put({ id: 1 });
			const store = Table.primaryStore;
			const seen = [];
			const getRange = store.getRange;
			store.getRange = function (options) {
				seen.push(options?.readaheadSize);
				return getRange.call(this, options);
			};
			try {
				const assessment = await assessBlobReferences({ [name]: Table });
				assert.deepStrictEqual(assessment.recordsScanned, { [name]: 1 });
			} finally {
				store.getRange = getRange;
			}
			assert.deepStrictEqual(seen, [BULK_SCAN_READAHEAD_BYTES]);
		});

		it('reports unverified when a reference resolves to a capture marker', async function () {
			const { name, Table } = newTable();
			await putBlob(Table, 1);
			const captured = await putBlob(Table, 2);
			writeFileSync(captured, createCaptureMarker('gone', 'reclaimed before the backup copied it'));
			const assessment = await assessBlobReferences({ [name]: Table });
			assert.strictEqual(assessment.blobIntegrity, 'unverified');
			assert.strictEqual(assessment.markers, 1);
			assert.deepStrictEqual(assessment.failures, []);
		});

		it('reports failed, naming the record, for a missing file and for a truncated one', async function () {
			const { name, Table } = newTable();
			const missing = await putBlob(Table, 'missing');
			const truncated = await putBlob(Table, 'truncated');
			const captured = await putBlob(Table, 'captured');
			unlinkSync(missing);
			truncateSync(truncated, statSync(truncated).size - 100);
			writeFileSync(captured, createCaptureMarker('pending', 'captured'));
			const assessment = await assessBlobReferences({ [name]: Table });
			assert.strictEqual(assessment.blobIntegrity, 'failed', 'a failure outranks a marker');
			assert.strictEqual(assessment.references, 3);
			assert.deepStrictEqual(
				assessment.failures.sort((a, b) => String(a.id).localeCompare(String(b.id))),
				[
					{ table: name, id: 'missing', state: 'missing' },
					{ table: name, id: 'truncated', state: 'incomplete' },
				]
			);
		});

		it('fails on a record it cannot decode, even one with no blobs', async function () {
			if (isLMDB) return this.skip();
			const { name, Table } = newTable();
			await Table.put({ id: 1 });
			await Table.put({ id: 3 });
			// the same column family, without Harper's record encoding, to store bytes no record decodes from
			expectHeaderlessValues(Table);
			const raw = RocksDatabase.open(Table.primaryStore.rootStore.path, {
				name: Table.primaryStore.name,
				encoding: 'binary',
			});
			try {
				raw.putSync(2, Buffer.from([0xc1, 0xc1, 0xc1]));
			} finally {
				raw.close();
			}
			await assert.rejects(assessBlobReferences({ [name]: Table }), (error) => {
				assert.match(error.message, new RegExp(`Could not read record 2 of table ${name} \\(after id 1\\)`));
				assert.ok(error.cause, 'the decode error is chained');
				return true;
			});
			const lenient = [...Table.primaryStore.getRange({ snapshot: false })].map(({ key }) => key);
			assert.deepStrictEqual(lenient, [1, 2, 3], 'other reads still decode leniently after the scan fails');
		});
	});

	describe('highestAuditedBlobFileId', function () {
		it('finds a file only the history references, which the current records do not', async function () {
			if (isLMDB) this.skip();
			const { name, Table } = newTable();
			const path = await putBlob(Table, 1);
			await Table.put({ id: 1 });
			const fileId = parseInt(
				path
					.split(sep)
					.slice(-3)
					.map((segment) => segment.padStart(3, '0'))
					.join(''),
				16
			);
			assert.strictEqual((await assessBlobReferences({ [name]: Table })).highestFileId, 0);
			assert.ok((await highestAuditedBlobFileId(Table.auditStore)) >= fileId);
		});

		it('skips an entry that will not decode, as replay and the orphan scan do', async function () {
			if (isLMDB) this.skip();
			const { Table } = newTable();
			await putBlob(Table, 1);
			const auditStore = Table.auditStore;
			const highest = await highestAuditedBlobFileId(auditStore);
			const [first] = auditStore.getRange({ start: 1, snapshot: false });
			const undecodable = {
				tableId: first.tableId,
				getValue() {
					throw new Error('Record references a shared structure missing on this node');
				},
			};
			const withUndecodable = {
				tableStores: auditStore.tableStores,
				getRange: (options) => [undecodable, ...auditStore.getRange(options)],
			};
			assert.strictEqual(await highestAuditedBlobFileId(withUndecodable), highest);
		});
	});

	describe('readBlobFileIdFloor', function () {
		const floorOf = (value) => readBlobFileIdFloor({ getBinary: () => value });

		it('reads an absent floor as none and a written one as its id', function () {
			assert.strictEqual(floorOf(undefined), 0);
			const bytes = Buffer.alloc(8);
			bytes.writeDoubleLE(0x1234, 0);
			assert.strictEqual(floorOf(new Uint8Array(bytes)), 0x1234);
		});

		it('throws on a floor it cannot read, rather than seed the counter below restored ids', function () {
			assert.throws(() => floorOf(new Uint8Array(3)), /blob file id floor .* not valid/);
			assert.throws(() => floorOf(new Uint8Array(8).fill(0xff)), /not valid/);
			assert.throws(
				() =>
					readBlobFileIdFloor({
						getBinary() {
							throw new Error('read failed');
						},
					}),
				/read failed/
			);
		});
	});
});
