'use strict';

const assert = require('node:assert');
const {
	existsSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
} = require('node:fs');
const { dirname, join } = require('node:path');
const { tmpdir } = require('node:os');
const {
	assertBlobSnapshotRestorable,
	assertEngineOnlyRestoreAllowed,
	blobSnapshotDir,
	blobsReadmeContent,
	copyBlobRootsByIndex,
	copyTree,
	snapshotBlobs,
	restoreBlobSnapshot,
	assertRestoreDestinationsUsable,
	deleteBlobSnapshot,
	purgeBlobSnapshots,
	fsyncTree,
} = require('#src/dataLayer/blobBackup');
const { classifyBlobFileForCapture, isSystemicIoError } = require('#src/resources/blob');
// `#js`: the test replaces an export, which a source ES module does not allow
const durableFile = require('#js/utility/durableFile');

// Lay out a blob root the way resources/blob.ts does: files nested a few directories deep by id,
// each an 8-byte header (type in the top 16 bits, body length in the low 48) followed by the body.
function blobFile(contents) {
	const body = Buffer.from(contents);
	const header = Buffer.alloc(8);
	header.writeUInt16BE(0, 0); // UNCOMPRESSED
	header.writeUIntBE(body.length, 2, 6);
	return Buffer.concat([header, body]);
}

function writeBlob(root, relPath, contents) {
	return writeRawBlob(root, relPath, blobFile(contents));
}

// A file placed in a blob root verbatim — used for the shapes a snapshot must refuse.
function writeRawBlob(root, relPath, bytes) {
	const full = join(root, relPath);
	mkdirSync(join(full, '..'), { recursive: true });
	writeFileSync(full, bytes);
	return full;
}

function blobBody(path) {
	return readFileSync(path).subarray(8).toString('utf8');
}

describe('blobBackup', function () {
	let tempDir;
	let backupDir;
	let rootA;
	let rootB;

	beforeEach(function () {
		tempDir = mkdtempSync(join(tmpdir(), 'harper.unit-test.blob-backup-'));
		backupDir = join(tempDir, 'backup');
		rootA = join(tempDir, 'blobs-a');
		rootB = join(tempDir, 'blobs-b');
	});

	afterEach(function () {
		if (tempDir) rmSync(tempDir, { recursive: true, force: true });
	});

	describe('snapshotBlobs', function () {
		it('captures every blob file across multiple roots, preserving structure by root index', async function () {
			writeBlob(rootA, '001/002/003', 'alpha');
			writeBlob(rootA, '001/002/004', 'beta');
			writeBlob(rootB, '005/006/007', 'gamma');

			await snapshotBlobs(backupDir, 1, [rootA, rootB]);

			const snap = blobSnapshotDir(backupDir, 1);
			assert.strictEqual(blobBody(join(snap, '0', '001/002/003')), 'alpha');
			assert.strictEqual(blobBody(join(snap, '0', '001/002/004')), 'beta');
			assert.strictEqual(blobBody(join(snap, '1', '005/006/007')), 'gamma');
		});

		it('substitutes a PENDING marker for a blob still being written, keeping its file id reserved', async function () {
			writeBlob(rootA, '001/002/003', 'complete');
			// What a write in progress looks like on disk: the real header is only stamped when the
			// stream ends, so until then the file carries the unknown-size placeholder and a short body.
			const placeholder = Buffer.alloc(8);
			placeholder.writeUInt16BE(0, 0);
			placeholder.writeUIntBE(0xffffffffffff, 2, 6);
			const inFlight = writeRawBlob(rootA, '001/002/004', Buffer.concat([placeholder, Buffer.from('partial')]));

			await snapshotBlobs(backupDir, 1, [rootA]);

			const snap = blobSnapshotDir(backupDir, 1);
			const captured = join(snap, '0', '001/002/004');
			assert.strictEqual(blobBody(join(snap, '0', '001/002/003')), 'complete');
			assert.ok(existsSync(captured), 'the file id must stay reserved so it cannot be reissued after a restore');
			assert.notStrictEqual(
				statSync(captured).ino,
				statSync(inFlight).ino,
				'a blob still being written must not share its inode with the snapshot'
			);
			assert.strictEqual(readFileSync(captured).readUInt16BE(0), 0xfe, 'expected a PENDING marker (retryable)');
			assert.ok(existsSync(inFlight), 'the live in-flight blob itself must be left alone');
		});

		it('preserves an existing PENDING marker rather than downgrading it to an absent blob', async function () {
			const marker = Buffer.alloc(8);
			marker.writeUInt16BE(0xfe, 0);
			marker.writeUIntBE(4, 2, 6);
			const src = writeRawBlob(rootA, '001/002/003', Buffer.concat([marker, Buffer.from('gone')]));

			await snapshotBlobs(backupDir, 1, [rootA]);

			const captured = join(blobSnapshotDir(backupDir, 1), '0', '001/002/003');
			assert.ok(existsSync(captured));
			assert.strictEqual(statSync(captured).ino, statSync(src).ino, 'a stable marker should be hard-linked as-is');
		});

		it('substitutes a marker for a truncated blob whose body is shorter than its header claims', async function () {
			const header = Buffer.alloc(8);
			header.writeUInt16BE(0, 0);
			header.writeUIntBE(500, 2, 6); // claims 500 bytes, only 4 present
			writeRawBlob(rootA, '001/002/003', Buffer.concat([header, Buffer.from('shrt')]));

			await snapshotBlobs(backupDir, 1, [rootA]);

			const captured = join(blobSnapshotDir(backupDir, 1), '0', '001/002/003');
			assert.strictEqual(readFileSync(captured).readUInt16BE(0), 0xfe);
		});

		it('captures a complete compressed blob rather than substituting for it', async function () {
			// A deflate body cannot be checked by length (its header records the *uncompressed* size), so
			// this is the branch that reads the body to decide.
			const { deflateSync } = require('node:zlib');
			const payload = Buffer.from('compressible '.repeat(64));
			const body = deflateSync(payload);
			const header = Buffer.alloc(8);
			header.writeUInt16BE(1, 0); // DEFLATE
			header.writeUIntBE(payload.length, 2, 6);
			const src = writeRawBlob(rootA, '001/002/003', Buffer.concat([header, body]));

			await snapshotBlobs(backupDir, 1, [rootA]);

			const captured = join(blobSnapshotDir(backupDir, 1), '0', '001/002/003');
			assert.strictEqual(statSync(captured).ino, statSync(src).ino, 'a whole compressed blob should link');
		});

		it('substitutes for a compressed blob whose body is truncated', async function () {
			const { deflateSync } = require('node:zlib');
			const payload = Buffer.from('compressible '.repeat(64));
			const body = deflateSync(payload);
			const header = Buffer.alloc(8);
			header.writeUInt16BE(1, 0);
			header.writeUIntBE(payload.length, 2, 6);
			writeRawBlob(rootA, '001/002/003', Buffer.concat([header, body.subarray(0, body.length - 8)]));

			await snapshotBlobs(backupDir, 1, [rootA]);

			const captured = join(blobSnapshotDir(backupDir, 1), '0', '001/002/003');
			assert.strictEqual(readFileSync(captured).readUInt16BE(0), 0xfe);
		});

		it('restores a substituted marker so the record reads as retryable rather than absent', async function () {
			const placeholder = Buffer.alloc(8);
			placeholder.writeUInt16BE(0, 0);
			placeholder.writeUIntBE(0xffffffffffff, 2, 6);
			writeRawBlob(rootA, '001/002/003', Buffer.concat([placeholder, Buffer.from('partial')]));

			await snapshotBlobs(backupDir, 1, [rootA]);
			rmSync(rootA, { recursive: true, force: true });
			await restoreBlobSnapshot(backupDir, 1, 'test', [rootA]);

			const restored = join(rootA, '001/002/003');
			assert.ok(existsSync(restored), 'the id must come back so it cannot be reissued');
			assert.strictEqual(readFileSync(restored).readUInt16BE(0), 0xfe, 'restored as PENDING (retryable), not absent');
		});

		it('skips .repair temporaries rather than linking them into the snapshot', async function () {
			writeBlob(rootA, '001/002/003', 'complete');
			writeBlob(rootA, '001/002/003.repair', 'half-repaired');

			await snapshotBlobs(backupDir, 1, [rootA]);

			const snap = blobSnapshotDir(backupDir, 1);
			assert.strictEqual(blobBody(join(snap, '0', '001/002/003')), 'complete');
			assert.strictEqual(existsSync(join(snap, '0', '001/002/003.repair')), false);
		});

		it('hard-links files when possible (same inode, no extra space) on the same filesystem', async function () {
			const src = writeBlob(rootA, '001/002/003', 'shared');
			await snapshotBlobs(backupDir, 1, [rootA]);
			const snapFile = join(blobSnapshotDir(backupDir, 1), '0', '001/002/003');
			assert.strictEqual(statSync(src).ino, statSync(snapFile).ino, 'expected a hard link (identical inode)');
		});

		it('is atomic: a snapshot dir either fully exists or not (temp dir is renamed into place)', async function () {
			writeBlob(rootA, '001/002/003', 'alpha');
			await snapshotBlobs(backupDir, 7, [rootA]);
			assert.ok(existsSync(blobSnapshotDir(backupDir, 7)));
			// no leftover temp directory
			assert.ok(!existsSync(blobSnapshotDir(backupDir, 7) + '.tmp'));
		});

		it('handles a database with no blobs yet (missing roots) without error', async function () {
			await snapshotBlobs(backupDir, 1, [rootA]);
			// an empty snapshot dir is created; restoring it just clears the target
			assert.ok(existsSync(blobSnapshotDir(backupDir, 1)));
		});

		it('writes a README documenting the layout and the root-index mapping', async function () {
			writeBlob(rootA, '001/002/003', 'alpha');
			await snapshotBlobs(backupDir, 1, [rootA, rootB]);
			const readme = readFileSync(join(backupDir, 'blobs', 'README.md'), 'utf8');
			assert.match(readme, /<backupId>\/<rootIndex>\/<shard1>\/<shard2>\/<fileId>/);
			assert.match(readme, /storage\.blobPaths/);
			assert.ok(readme.includes(`0 -> ${rootA}`), 'root index 0 must map to the first root');
			assert.ok(readme.includes(`1 -> ${rootB}`), 'root index 1 must map to the second root');
			assert.match(readme, /0xfe.*PENDING/);
			assert.match(readme, /0xff.*ERROR/);
		});
	});

	describe('blob capture classification', function () {
		it('classifies a blob reclaimed before it can be opened as gone', async function () {
			assert.strictEqual(await classifyBlobFileForCapture(join(rootA, '001/002/003')), 'gone');
		});

		it('recognizes only host-level I/O errors as systemic', function () {
			for (const code of ['EMFILE', 'ENFILE', 'ENOSPC', 'EIO', 'EROFS']) {
				assert.strictEqual(isSystemicIoError(Object.assign(new Error(code), { code })), true);
			}
			assert.strictEqual(isSystemicIoError(Object.assign(new Error('permission denied'), { code: 'EACCES' })), false);
		});
	});

	// copy-db copies blob roots through the same primitive, into a standalone directory beside the
	// database copy rather than a backup repository (harper#2048).
	describe('copyBlobRootsByIndex', function () {
		it('copies every root into its index directory and replaces a previous copy', async function () {
			writeBlob(rootA, '001/002/003', 'alpha');
			writeBlob(rootB, '005/006/007', 'gamma');
			const destination = join(tempDir, 'copy.mdb-blobs');

			await copyBlobRootsByIndex(destination, [rootA, rootB]);
			assert.strictEqual(blobBody(join(destination, '0', '001/002/003')), 'alpha');
			assert.strictEqual(blobBody(join(destination, '1', '005/006/007')), 'gamma');
			assert.ok(!existsSync(destination + '.tmp'), 'the staging directory is renamed into place, not left behind');

			rmSync(join(rootA, '001/002/003'));
			writeBlob(rootA, '001/002/009', 'delta');
			await copyBlobRootsByIndex(destination, [rootA, rootB]);
			assert.ok(!existsSync(join(destination, '0', '001/002/003')), 'a stale file from the previous copy is gone');
			assert.strictEqual(blobBody(join(destination, '0', '001/002/009')), 'delta');
		});
	});

	describe('copyTree', function () {
		it('reports one unit of progress per file, so a caller inside a claim window can prove it is alive', async function () {
			writeBlob(rootA, '001/002/003', 'alpha');
			writeBlob(rootA, '001/002/004', 'beta');
			writeBlob(rootA, '007/008/009', 'gamma');
			let ticks = 0;

			const counts = await copyTree(rootA, join(tempDir, 'walked'), true, undefined, () => ticks++);

			// Branch materialization holds a cross-thread claim for the whole walk; without a tick per file
			// a big enough base times every waiting thread out while this is healthily copying.
			assert.strictEqual(ticks, 3, 'every file walked reports progress');
			assert.strictEqual(counts.captured, 3);
			assert.strictEqual(counts.copied, 0, 'a same-filesystem walk hard-links and copies nothing');
		});
	});

	describe('blobsReadmeContent', function () {
		it('documents the copy layout without a backup-id level and maps every root index', function () {
			const readme = blobsReadmeContent([rootA, rootB], { variant: 'copy' });
			assert.match(readme, /<rootIndex>\/<shard1>\/<shard2>\/<fileId>/);
			assert.doesNotMatch(readme, /<backupId>/, 'a copy has no backup id');
			assert.match(readme, /copy-db/);
			assert.ok(readme.includes(`0 -> ${rootA}`));
			assert.ok(readme.includes(`1 -> ${rootB}`));
		});

		it('keeps the managed and archive variants distinguishable', function () {
			assert.match(blobsReadmeContent([rootA]), /<backupId>\/<rootIndex>/);
			assert.match(blobsReadmeContent([rootA], { variant: 'archive' }), /get_backup/);
			assert.doesNotMatch(blobsReadmeContent([rootA], { variant: 'archive' }), /<backupId>/);
		});
	});

	describe('restoreBlobSnapshot', function () {
		it('restores blobs exactly: a blob deleted after the backup returns, one added after it is dropped', async function () {
			// Harper blobs are content-addressed: each write is a new fileId (new path) and a delete
			// unlinks the path — so mutation after a backup is add/remove of distinct paths, not an
			// in-place overwrite. Restore must bring back a deleted blob and drop a newly-added one.
			writeBlob(rootA, '001/002/003', 'original');
			await snapshotBlobs(backupDir, 1, [rootA]);

			rmSync(join(rootA, '001/002/003')); // blob deleted after the backup
			writeBlob(rootA, '009/009/009', 'added-after-backup'); // blob added after the backup

			await restoreBlobSnapshot(backupDir, 1, 'testdb', [rootA]);

			assert.strictEqual(
				blobBody(join(rootA, '001/002/003')),
				'original',
				'a blob deleted after the backup must be restored'
			);
			assert.ok(!existsSync(join(rootA, '009/009/009')), 'a blob added after the backup must not survive the restore');
		});

		it('restores each root back to its original index', async function () {
			writeBlob(rootA, 'a/a/a', 'from-a');
			writeBlob(rootB, 'b/b/b', 'from-b');
			await snapshotBlobs(backupDir, 1, [rootA, rootB]);
			rmSync(rootA, { recursive: true, force: true });
			rmSync(rootB, { recursive: true, force: true });

			await restoreBlobSnapshot(backupDir, 1, 'testdb', [rootA, rootB]);

			assert.strictEqual(blobBody(join(rootA, 'a/a/a')), 'from-a');
			assert.strictEqual(blobBody(join(rootB, 'b/b/b')), 'from-b');
		});

		it('rejects (without purging) a backup with more blob roots than the current config', async function () {
			writeBlob(rootA, 'a/a/a', 'from-a');
			writeBlob(rootB, 'b/b/b', 'from-b');
			await snapshotBlobs(backupDir, 1, [rootA, rootB]); // captured with two roots

			// restoring into a single-root configuration would mis-address root-index-1 blobs
			writeBlob(rootA, 'existing/1/2', 'preexisting');
			await assert.rejects(
				restoreBlobSnapshot(backupDir, 1, 'testdb', [rootA]),
				(error) => error.statusCode === 400 && /blob root/.test(error.message)
			);
			// the single root must not have been purged before the rejection
			assert.strictEqual(
				blobBody(join(rootA, 'existing/1/2')),
				'preexisting',
				'a rejected restore must not purge the blob root'
			);
		});

		it('restores the same bytes when asked to make them durable', async function () {
			const nested = writeBlob(rootA, '001/002/003', 'original');
			const second = writeBlob(rootB, 'b/b/b', 'x'.repeat(70000));
			const expected = [readFileSync(nested), readFileSync(second)];
			await snapshotBlobs(backupDir, 1, [rootA, rootB]);
			rmSync(rootA, { recursive: true, force: true });
			writeBlob(rootB, '009/009/009', 'added-after-backup');

			await restoreBlobSnapshot(backupDir, 1, 'testdb', [rootA, rootB], { durable: true });

			assert.deepStrictEqual([readFileSync(nested), readFileSync(second)], expected);
			assert.ok(!existsSync(join(rootB, '009/009/009')), 'a durable restore is still an exact one');
		});

		it('refuses a blob root that is a symbolic link, leaving the link and the blobs it points to', async function () {
			writeBlob(rootA, '001/002/003', 'original');
			await snapshotBlobs(backupDir, 1, [rootA]);
			const elsewhere = join(tempDir, 'elsewhere');
			writeBlob(elsewhere, '001/002/003', 'where-the-link-points');
			rmSync(rootA, { recursive: true });
			// a junction on Windows, which needs no privilege; a plain symlink elsewhere
			symlinkSync(elsewhere, rootA, 'junction');

			await assert.rejects(restoreBlobSnapshot(backupDir, 1, 'testdb', [rootA]), (error) => {
				assert.strictEqual(error.statusCode, 409);
				assert.match(error.message, /blob path .* is a symbolic link to ".*elsewhere(\\\\)*"/);
				return true;
			});
			assert.ok(lstatSync(rootA).isSymbolicLink(), 'the link is still there');
			assert.strictEqual(blobBody(join(elsewhere, '001/002/003')), 'where-the-link-points');
		});

		it('leaves live blobs untouched when the backup has no blob snapshot (engine-only backup)', async function () {
			writeBlob(rootA, '001/002/003', 'live');
			// no snapshotBlobs call for backup 2
			await restoreBlobSnapshot(backupDir, 2, 'testdb', [rootA]);
			assert.strictEqual(blobBody(join(rootA, '001/002/003')), 'live', 'existing blobs must be preserved');
		});
	});

	describe('fsyncTree', function () {
		it('flushes a nested tree and leaves every file as it was', async function () {
			const files = [
				writeBlob(rootA, '001/002/003', 'one'),
				writeBlob(rootA, '001/004', 'two'),
				writeBlob(rootA, 'top', 'three'),
			];
			const before = files.map((file) => readFileSync(file));
			await fsyncTree(rootA);
			assert.deepStrictEqual(
				files.map((file) => readFileSync(file)),
				before
			);
		});

		it('accepts a root that does not exist or holds no files', async function () {
			await fsyncTree(join(tempDir, 'never-created'));
			mkdirSync(join(rootA, 'empty', 'nested'), { recursive: true });
			await fsyncTree(rootA);
		});

		it('flushes every directory, the root and its entry in its parent when the tree holds only empty directories', async function () {
			mkdirSync(join(rootA, 'empty', 'nested'), { recursive: true });
			const flushed = [];
			// fsyncTree reads it through the module object at call time; a directory fsync leaves no trace to observe
			const original = durableFile.fsyncDirectoryAsync;
			durableFile.fsyncDirectoryAsync = (directory) => {
				// other suites' queued fsyncs can land while this one awaits
				if (directory === dirname(rootA) || directory.startsWith(rootA)) flushed.push(directory);
				return original(directory);
			};
			try {
				await fsyncTree(rootA);
			} finally {
				durableFile.fsyncDirectoryAsync = original;
			}
			assert.deepStrictEqual(
				flushed.sort(),
				[dirname(rootA), rootA, join(rootA, 'empty'), join(rootA, 'empty', 'nested')].sort()
			);
		});
	});

	describe('deleteBlobSnapshot', function () {
		it('removes a single backup id snapshot and is a no-op when absent', async function () {
			writeBlob(rootA, '001/002/003', 'alpha');
			await snapshotBlobs(backupDir, 1, [rootA]);
			await deleteBlobSnapshot(backupDir, 1);
			assert.ok(!existsSync(blobSnapshotDir(backupDir, 1)));
			// no throw on a missing snapshot
			await deleteBlobSnapshot(backupDir, 999);
		});
	});

	describe('purgeBlobSnapshots', function () {
		it('deletes every snapshot except the kept ids', async function () {
			writeBlob(rootA, '001/002/003', 'alpha');
			await snapshotBlobs(backupDir, 1, [rootA]);
			await snapshotBlobs(backupDir, 2, [rootA]);
			await snapshotBlobs(backupDir, 3, [rootA]);

			await purgeBlobSnapshots(backupDir, new Set([3]));

			assert.ok(!existsSync(blobSnapshotDir(backupDir, 1)));
			assert.ok(!existsSync(blobSnapshotDir(backupDir, 2)));
			assert.ok(existsSync(blobSnapshotDir(backupDir, 3)));
		});

		it('is a no-op when no blob snapshots exist', async function () {
			await purgeBlobSnapshots(backupDir, new Set([1]));
		});
	});

	describe('assertRestoreDestinationsUsable', function () {
		let databaseDir;
		beforeEach(function () {
			databaseDir = join(tempDir, 'db');
		});

		/** A link whose target is gone: made while its target exists, as a junction must be on Windows. */
		function danglingLink(path) {
			const target = join(tempDir, `gone-${Math.random().toString(36).slice(2)}`);
			mkdirSync(target);
			symlinkSync(target, path, 'junction');
			rmSync(target, { recursive: true });
			return target;
		}

		const refusal = (pattern) => (error) => {
			assert.strictEqual(error.statusCode, 409);
			assert.match(error.message, pattern);
			return true;
		};

		it('admits directories, absent destinations below a directory, and a linked ancestor', async function () {
			mkdirSync(databaseDir);
			mkdirSync(rootA);
			const linkedParent = join(tempDir, 'linked-parent');
			mkdirSync(join(tempDir, 'parent-target'));
			symlinkSync(join(tempDir, 'parent-target'), linkedParent, 'junction');
			await assertRestoreDestinationsUsable('testdb', databaseDir, [rootA, rootB, join(linkedParent, 'testdb')]);
		});

		it('follows a live link at the database directory', async function () {
			mkdirSync(join(tempDir, 'db-target'));
			symlinkSync(join(tempDir, 'db-target'), databaseDir, 'junction');
			await assertRestoreDestinationsUsable('testdb', databaseDir, [rootA]);
		});

		it('refuses a link at a blob root, live or dangling, but not one it leaves in place', async function () {
			mkdirSync(databaseDir);
			mkdirSync(join(tempDir, 'blob-target'));
			symlinkSync(join(tempDir, 'blob-target'), rootA, 'junction');
			await assert.rejects(
				assertRestoreDestinationsUsable('testdb', databaseDir, [rootA]),
				refusal(/blob path .*blobs-a is a symbolic link to ".*blob-target(\\\\)*":/)
			);
			danglingLink(rootB);
			await assert.rejects(
				assertRestoreDestinationsUsable('testdb', databaseDir, [rootB]),
				refusal(/blob path .*blobs-b is a symbolic link to ".*gone-[^"]*(\\\\)*": the restore replaces/)
			);
			await assertRestoreDestinationsUsable('testdb', databaseDir, []);
		});

		it('refuses a dangling link at the database directory, and one to a file', async function () {
			danglingLink(databaseDir);
			await assert.rejects(
				assertRestoreDestinationsUsable('testdb', databaseDir, []),
				refusal(/database directory .* is a symbolic link to ".*", which does not exist/)
			);
			rmSync(databaseDir);
			writeFileSync(join(tempDir, 'a-file'), '');
			// a file symlink needs privilege on Windows, where a junction cannot name a file
			if (process.platform === 'win32') return;
			symlinkSync(join(tempDir, 'a-file'), databaseDir, 'file');
			await assert.rejects(
				assertRestoreDestinationsUsable('testdb', databaseDir, []),
				refusal(/database directory .* is a symbolic link to ".*a-file":/)
			);
		});

		it('refuses a file at the database directory or a blob root, where the restore would fail after marking', async function () {
			writeFileSync(databaseDir, '');
			await assert.rejects(
				assertRestoreDestinationsUsable('testdb', databaseDir, []),
				refusal(/database directory .* is not a directory/)
			);
			rmSync(databaseDir);
			writeFileSync(rootA, '');
			await assert.rejects(
				assertRestoreDestinationsUsable('testdb', databaseDir, [rootA]),
				refusal(/blob path .*blobs-a is not a directory/)
			);
		});

		it('reads a path with a trailing separator as the link it names, not its target', async function () {
			mkdirSync(join(tempDir, 'blob-target'));
			symlinkSync(join(tempDir, 'blob-target'), rootA, 'junction');
			await assert.rejects(
				assertRestoreDestinationsUsable('testdb', `${databaseDir}/`, [`${rootA}/`]),
				refusal(/blob path .*blobs-a is a symbolic link/)
			);
			danglingLink(databaseDir);
			await assert.rejects(
				assertRestoreDestinationsUsable('testdb', `${databaseDir}/`, []),
				refusal(/database directory .* is a symbolic link to ".*", which does not exist/)
			);
		});

		it('checks the path the restore writes when a `..` follows a link, rather than folding it', async function () {
			// Windows folds `..` before following a link, as path.resolve does
			if (process.platform === 'win32') this.skip();
			const elsewhere = join(tempDir, 'elsewhere');
			mkdirSync(join(elsewhere, 'nested'), { recursive: true });
			mkdirSync(join(elsewhere, 'db'));
			symlinkSync(join(elsewhere, 'nested'), join(tempDir, 'jump'));
			danglingLink(join(tempDir, 'db'));
			await assertRestoreDestinationsUsable('testdb', join(tempDir, 'jump') + '/../db', []);
		});

		it('refuses a destination below a link loop', async function () {
			const loop = join(tempDir, 'loop');
			symlinkSync(loop, loop, 'junction');
			await assert.rejects(
				assertRestoreDestinationsUsable('testdb', databaseDir, [join(loop, 'testdb')]),
				refusal(/loop, where its blob path .* would be created, is a symbolic link/)
			);
		});

		it('refuses an absent destination below a dangling link or a file, as a lost volume leaves it', async function () {
			mkdirSync(databaseDir);
			const lostVolume = join(tempDir, 'lost-volume');
			danglingLink(lostVolume);
			await assert.rejects(
				assertRestoreDestinationsUsable('testdb', databaseDir, [join(lostVolume, 'testdb')]),
				refusal(/lost-volume, where its blob path .* would be created, is a symbolic link .*which does not exist/)
			);
			writeFileSync(join(tempDir, 'not-a-dir'), '');
			await assert.rejects(
				assertRestoreDestinationsUsable('testdb', join(tempDir, 'not-a-dir', 'db'), []),
				refusal(/not-a-dir, where its database directory .* would be created, is not a directory/)
			);
		});

		it('names a drive that no longer exists as missing, not as something to move aside', async function () {
			const drive = [...'ZYXWVUTSRQPONMLKJIHGFED'].map((letter) => `${letter}:\\`).find((root) => !existsSync(root));
			if (process.platform !== 'win32' || !drive) this.skip();
			mkdirSync(databaseDir);
			await assert.rejects(
				assertRestoreDestinationsUsable('testdb', databaseDir, [join(drive, 'blobs', 'testdb')]),
				(error) => {
					refusal(/where its blob path .* would be created, is missing: .* Reconnect its volume, or correct/)(error);
					assert.doesNotMatch(error.message, /Move it aside/);
					return true;
				}
			);
		});
	});

	describe('assertBlobSnapshotRestorable', function () {
		const engineOnly = (blobRootCount) => ({ blobs: false, producer: { blob_root_count: blobRootCount } });
		const refusal = (error) => error.statusCode === 400 && /storage\.blobPaths/.test(error.message);

		it('refuses a snapshot with more roots than the database has', async function () {
			writeBlob(rootA, 'a/a/a', 'from-a');
			writeBlob(rootB, 'b/b/b', 'from-b');
			await snapshotBlobs(backupDir, 1, [rootA, rootB]);
			await assert.rejects(assertBlobSnapshotRestorable(backupDir, 1, [rootA]), refusal);
			await assertBlobSnapshotRestorable(backupDir, 1, [rootA, rootB]);
		});

		it('refuses an engine-only backup whose manifest records more roots than the database has', async function () {
			await assert.rejects(
				assertBlobSnapshotRestorable(backupDir, 1, [rootA], engineOnly(2)),
				(error) => refusal(error) && /its database had 2 blob root\(s\)/.test(error.message)
			);
			await assertBlobSnapshotRestorable(backupDir, 1, [rootA, rootB], engineOnly(2));
			await assertBlobSnapshotRestorable(backupDir, 1, [rootA], engineOnly(1));
		});

		it('holds a manifest whose blobs flag is missing or not a boolean to its count, as apply treats it as engine-only', async function () {
			for (const blobs of [null, undefined, 0]) {
				await assert.rejects(
					assertBlobSnapshotRestorable(backupDir, 1, [rootA], { blobs, producer: { blob_root_count: 2 } }),
					refusal
				);
			}
		});

		it('admits an engine-only backup that recorded no count: 0 before it was recorded, or no producer at all', async function () {
			await assertBlobSnapshotRestorable(backupDir, 1, [rootA], engineOnly(0));
			await assertBlobSnapshotRestorable(backupDir, 1, [rootA], { blobs: false });
		});

		it('refuses an engine-only backup whose recorded count is not a count', async function () {
			const producers = ['2', -1, 1.5, null].map((malformed) => engineOnly(malformed));
			for (const manifest of [...producers, { blobs: false, producer: {} }]) {
				await assert.rejects(
					assertBlobSnapshotRestorable(backupDir, 1, [rootA], manifest),
					(error) => error.statusCode === 400 && /no valid 'blob_root_count'/.test(error.message)
				);
			}
		});

		it('counts a backup with blobs by its snapshot, not by its manifest', async function () {
			writeBlob(rootA, 'a/a/a', 'from-a');
			await snapshotBlobs(backupDir, 1, [rootA]);
			await assertBlobSnapshotRestorable(backupDir, 1, [rootA], { blobs: true, producer: { blob_root_count: 2 } });
		});
	});

	describe('assertEngineOnlyRestoreAllowed', function () {
		const engineOnly = { backupHasBlobs: false, allowEngineOnly: false };

		it('refuses any blob-excluding backup without the opt-in, whatever the destination holds', function () {
			// Decided from the manifest alone: files present can belong to other records, and empty roots
			// leave every restored reference missing.
			writeBlob(rootA, '001/002/003', 'alpha');
			for (const database of ['somedb', 'somedb-copy']) {
				assert.throws(
					() => assertEngineOnlyRestoreAllowed(database, engineOnly),
					(error) => error.statusCode === 400 && /allow_engine_only/.test(error.message)
				);
			}
		});

		it('explains both hazards, so a new target is not read as an escape', function () {
			assert.throws(
				() => assertEngineOnlyRestoreAllowed('somedb', engineOnly),
				(error) =>
					/no longer belongs to it/.test(error.message) &&
					/as a new target database has none, every record's blob is missing/.test(error.message) &&
					/accept_unverified_blobs/.test(error.message)
			);
		});

		it('does not touch the filesystem to reach its verdict', function () {
			// It used to walk the roots to tailor the message, which turned a deterministic 400 into a
			// traversal that can be slow or fail outright on an unreadable root.
			assert.throws(() => assertEngineOnlyRestoreAllowed('somedb', engineOnly), /allow_engine_only/);
		});

		it('allows it once the operator opts in', function () {
			writeBlob(rootA, '001/002/003', 'alpha');
			assertEngineOnlyRestoreAllowed('somedb', { ...engineOnly, allowEngineOnly: true });
		});

		it('never applies to a backup that captured blobs', function () {
			writeBlob(rootA, '001/002/003', 'alpha');
			assertEngineOnlyRestoreAllowed('somedb', { ...engineOnly, backupHasBlobs: true });
		});
	});
});
