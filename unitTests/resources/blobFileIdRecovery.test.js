require('../testUtils');
const assert = require('node:assert');
const { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { dirname, join } = require('node:path');
const { setupTestDBPath } = require('../testUtils');
const { table } = require('#src/resources/databases');
const { setMainIsWorker } = require('#src/server/threads/manageThreads');
const {
	findHighestBlobFileId,
	getFileId,
	getFilePathForBlob,
	getRootBlobPathsForDB,
	databasePaths,
	isSaving,
} = require('#src/resources/blob');

function seedFile(root, relPath, content = 'seeded') {
	const fullPath = join(root, relPath);
	mkdirSync(dirname(fullPath), { recursive: true });
	writeFileSync(fullPath, content);
	return fullPath;
}

describe('Blob file-id recovery', () => {
	const tempDirs = [];

	function makeTempRoot(prefix = 'blob-id-recovery-') {
		const dir = mkdtempSync(join(tmpdir(), prefix));
		tempDirs.push(dir);
		return dir;
	}

	before(() => {
		setupTestDBPath();
		setMainIsWorker(true);
	});

	after(() => {
		for (const dir of tempDirs) {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	describe('findHighestBlobFileId', () => {
		it('recovers highest id from a zero-padded 000 middle directory (1/000/abc -> next 0x1000abd)', () => {
			const root = makeTempRoot();
			seedFile(root, '1/000/001');
			seedFile(root, '1/000/abc');
			assert.strictEqual(findHighestBlobFileId([root]), 0x1000abc);
			assert.strictEqual(findHighestBlobFileId([root]) + 1, 0x1000abd);
		});

		it('recovers highest id from a zero-padded 0ff middle directory (1/0ff/fff -> next 0x1100000)', () => {
			const root = makeTempRoot();
			seedFile(root, '1/000/abc');
			seedFile(root, '1/0ff/fff');
			assert.strictEqual(findHighestBlobFileId([root]), 0x10fffff);
			assert.strictEqual(findHighestBlobFileId([root]) + 1, 0x1100000);
		});

		it('keeps unpadded low ids unchanged (0/5/abc -> next 0x5abd)', () => {
			const root = makeTempRoot();
			seedFile(root, '0/0/1');
			seedFile(root, '0/5/abc');
			assert.strictEqual(findHighestBlobFileId([root]), 0x5abc);
			assert.strictEqual(findHighestBlobFileId([root]) + 1, 0x5abd);
		});

		it('returns 0 for empty or nonexistent roots (next id 1)', () => {
			const emptyRoot = makeTempRoot();
			const missingRoot = join(emptyRoot, 'does-not-exist');
			assert.strictEqual(findHighestBlobFileId([emptyRoot]), 0);
			assert.strictEqual(findHighestBlobFileId([missingRoot]), 0);
		});

		it('recovers 10+ hex digit ids whose top directory is zero-padded', () => {
			const rootA = makeTempRoot();
			seedFile(rootA, '00a/00b/100c');
			assert.strictEqual(findHighestBlobFileId([rootA]), 0x100a00b00c);
			assert.strictEqual(findHighestBlobFileId([rootA]) + 1, 0x100a00b00d);

			const rootB = makeTempRoot();
			seedFile(rootB, '000/000/1000');
			assert.strictEqual(findHighestBlobFileId([rootB]), 0x1000000000);
			assert.strictEqual(findHighestBlobFileId([rootB]) + 1, 0x1000000001);
		});

		it('checks all directories tied at the same numeric level value (e.g. 0 vs 000, 1 vs 001)', () => {
			const rootZero = makeTempRoot();
			seedFile(rootZero, '0/5/abc');
			seedFile(rootZero, '000/000/1000');
			assert.strictEqual(findHighestBlobFileId([rootZero]), 0x1000000000);

			const rootOne = makeTempRoot();
			seedFile(rootOne, '1/0ff/fff');
			seedFile(rootOne, '001/000/1005');
			assert.strictEqual(findHighestBlobFileId([rootOne]), 0x1001000005);

			// An empty zero-padded sibling must not mask files in the unpadded directory of the same numeric value.
			const rootEmptyTie = makeTempRoot();
			seedFile(rootEmptyTie, '1/fff/fff');
			mkdirSync(join(rootEmptyTie, '001'), { recursive: true });
			assert.strictEqual(findHighestBlobFileId([rootEmptyTie]), 0x1ffffff);
		});

		it('ignores .repair files and other non-hex entries at every level', () => {
			const repairOnly = makeTempRoot();
			seedFile(repairOnly, '0/0/00f.repair');
			assert.strictEqual(findHighestBlobFileId([repairOnly]), 0);

			const mixed = makeTempRoot();
			seedFile(mixed, '0/0/5');
			seedFile(mixed, '0/0/00f.repair');
			seedFile(mixed, '0/0/abc.tmp');
			seedFile(mixed, '0/0/0x99');
			seedFile(mixed, '0/0/.DS_Store');
			mkdirSync(join(mixed, '0/0/fff'), { recursive: true });
			// Non-hex or over-wide directory names and stray regular files at dir levels are ignored.
			mkdirSync(join(mixed, 'dead'), { recursive: true });
			mkdirSync(join(mixed, '0x10'), { recursive: true });
			mkdirSync(join(mixed, '0/dead'), { recursive: true });
			writeFileSync(join(mixed, 'fff'), 'stray-file-at-level-0');
			writeFileSync(join(mixed, '0/fff'), 'stray-file-at-level-1');
			// Hex filename that would overflow Number.MAX_SAFE_INTEGER is ignored.
			seedFile(mixed, '0/0/ffffffffffffffffffff');
			assert.strictEqual(findHighestBlobFileId([mixed]), 5);
		});

		it('takes the maximum across multiple storage roots', () => {
			const root1 = makeTempRoot();
			const root2 = makeTempRoot();
			const missing = join(root1, 'absent');
			seedFile(root1, '0/5/abc');
			seedFile(root2, '1/000/abc');
			assert.strictEqual(findHighestBlobFileId([root1, root2]), 0x1000abc);
			assert.strictEqual(findHighestBlobFileId([root2, root1]), 0x1000abc);
			assert.strictEqual(findHighestBlobFileId([missing, root1, root2]), 0x1000abc);
		});

		it('preserves the bucket floor when the highest directory is empty', () => {
			const rootLevel1Empty = makeTempRoot();
			seedFile(rootLevel1Empty, '1/004/fff');
			mkdirSync(join(rootLevel1Empty, '1/005'), { recursive: true });
			assert.strictEqual(findHighestBlobFileId([rootLevel1Empty]), 0x1005000);

			const rootLevel0Empty = makeTempRoot();
			seedFile(rootLevel0Empty, '0/fff/fff');
			mkdirSync(join(rootLevel0Empty, '1'), { recursive: true });
			assert.strictEqual(findHighestBlobFileId([rootLevel0Empty]), 0x1000000);
		});
	});

	describe('getNextFileId allocator initialization on fresh databases', () => {
		const payload = Buffer.alloc(65536, 0x42);

		async function writeFileBackedBlob(TestTable, id) {
			const blob = await createBlob(payload);
			await TestTable.put({ id, blob });
			const pending = isSaving(blob);
			if (pending) await pending;
			return blob;
		}

		function makeFreshTable(database) {
			return table({
				table: 'BlobRecoveryItem',
				database,
				attributes: [
					{ name: 'id', isPrimaryKey: true },
					{ name: 'blob', type: 'Blob' },
				],
			});
		}

		it('(a) allocates 0x1000abd and preserves existing 1/000/001 when highest file is 1/000/abc', async () => {
			const TestTable = makeFreshTable('blob_id_rec_a');
			const [root] = getRootBlobPathsForDB(TestTable.primaryStore.rootStore);
			const sentinel = 'sentinel-blob-1000001';
			const sentinelPath = seedFile(root, '1/000/001', sentinel);
			seedFile(root, '1/000/abc', 'sentinel-blob-1000abc');

			const blob = await writeFileBackedBlob(TestTable, 'row-a');
			assert.strictEqual(getFileId(blob), '1000abd');
			assert.strictEqual(readFileSync(sentinelPath, 'utf8'), sentinel);
			assert.ok(existsSync(join(root, '1/000/abd')));
		});

		it('(b) allocates 0x1100000 and preserves 1/0ff/001 when highest file is 1/0ff/fff', async () => {
			const TestTable = makeFreshTable('blob_id_rec_b');
			const [root] = getRootBlobPathsForDB(TestTable.primaryStore.rootStore);
			const sentinel = 'sentinel-blob-10ff001';
			const sentinelPath = seedFile(root, '1/0ff/001', sentinel);
			seedFile(root, '1/0ff/fff', 'sentinel-blob-10fffff');

			const blob = await writeFileBackedBlob(TestTable, 'row-b');
			assert.strictEqual(getFileId(blob), '1100000');
			assert.strictEqual(readFileSync(sentinelPath, 'utf8'), sentinel);
			assert.ok(existsSync(join(root, '1/100/000')));
		});

		it('(c) keeps unpadded low ids unchanged (0/5/abc -> 5abd)', async () => {
			const TestTable = makeFreshTable('blob_id_rec_c');
			const [root] = getRootBlobPathsForDB(TestTable.primaryStore.rootStore);
			seedFile(root, '0/5/abc', 'sentinel-blob-5abc');

			const blob = await writeFileBackedBlob(TestTable, 'row-c');
			assert.strictEqual(getFileId(blob), '5abd');
			assert.ok(existsSync(join(root, '0/5/abd')));
		});

		it('(d) allocates past a 10+ hex digit id in a zero-padded top directory', async () => {
			const TestTable = makeFreshTable('blob_id_rec_d');
			const [root] = getRootBlobPathsForDB(TestTable.primaryStore.rootStore);
			const existing = 'sentinel-blob-100a00b00c';
			const existingPath = seedFile(root, '00a/00b/100c', existing);

			const blob = await writeFileBackedBlob(TestTable, 'row-d');
			assert.strictEqual(getFileId(blob), '100a00b00d');
			assert.strictEqual(readFileSync(existingPath, 'utf8'), existing);
			assert.ok(existsSync(join(root, '00a/00b/100d')));
		});

		it('(e) ignores 0/0/00f.repair rather than misparsing it into a huge id', async () => {
			const TestTable = makeFreshTable('blob_id_rec_e');
			const [root] = getRootBlobPathsForDB(TestTable.primaryStore.rootStore);
			seedFile(root, '0/0/5', 'sentinel-blob-5');
			seedFile(root, '0/0/00f.repair', 'interrupted-repair');

			const blob = await writeFileBackedBlob(TestTable, 'row-e');
			assert.strictEqual(getFileId(blob), '6');
			assert.ok(existsSync(join(root, '0/0/6')));
		});

		it('(f) takes the maximum across multiple configured storage roots', async () => {
			const TestTable = makeFreshTable('blob_id_rec_f');
			const rootStore = TestTable.primaryStore.rootStore;
			const rootA = makeTempRoot('blob-id-rec-f-a-');
			const rootB = makeTempRoot('blob-id-rec-f-b-');
			seedFile(rootA, '0/5/abc', 'low-root-a');
			seedFile(rootB, '1/000/abc', 'high-root-b');
			databasePaths.set(rootStore, [rootA, rootB]);

			const blob = await writeFileBackedBlob(TestTable, 'row-f');
			assert.strictEqual(getFileId(blob), '1000abd');
			assert.ok(existsSync(getFilePathForBlob(blob)));
		});
	});
});
