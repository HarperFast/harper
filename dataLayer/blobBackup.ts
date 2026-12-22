'use strict';

import { existsSync } from 'node:fs';
import {
	copyFile,
	link,
	lstat,
	mkdir,
	open,
	readdir,
	readlink,
	rename,
	rm,
	stat,
	unlink,
	writeFile,
} from 'node:fs/promises';
import { dirname, join, parse, relative, sep } from 'node:path';
import { ClientError } from '../utility/errors/hdbError.ts';
import type { BackupManifest } from './backupManifest.ts';
import logger from '../utility/logging/harper_logger.ts';
import { isUnsupportedSyncError } from '../utility/fsync.ts';
import { fsyncDirectoryAsync } from '../utility/durableFile.ts';
import {
	type BlobCaptureDisposition,
	classifyBlobFileForCapture,
	createCaptureMarker,
	isSystemicIoError,
} from '../resources/blob.ts';

/**
 * Managed-backup snapshotting of a database's file-backed blobs.
 *
 * A database's blobs live in one or more root directories *outside* the RocksDB directory (see
 * `resources/blob.ts` `getBlobPathsForDatabaseName`), so the engine's own backup does not capture
 * them. These helpers snapshot the blob roots alongside a RocksDB managed backup and restore them
 * with it, so a restored database's records still resolve their file-backed blobs.
 *
 * Layout mirrors the binding's transaction-log snapshots (`<backupDir>/transaction_logs/<id>/`): a
 * full, non-incremental copy per backup at `<backupDir>/blobs/<backupId>/<rootIndex>/<relpath>`,
 * where `rootIndex` is the position of the source root in the database's blob-root list (preserved
 * so a multi-root database restores each root back to its original slot). Files are hard-linked when
 * possible (cheap, no extra space on the same filesystem) and copied otherwise (never symlinked, so
 * a snapshot is a standalone set of files that survives independent of the live blob).
 *
 * Harper does not freeze blob writes for a backup, and a blob is written in place at its final path,
 * so the walk can meet one that is still growing. Hard-linking that inode would put bytes in the
 * snapshot that keep changing after it was taken. Every entry returned by the walk is therefore
 * classified (`captureBlobFile`): a complete blob is linked, and one that becomes unavailable or is
 * not yet complete is replaced by a marker rather than dropped. This closes the classify-to-capture
 * race and keeps that file id reserved; a file reclaimed before its parent directory is read remains
 * outside the snapshot.
 *
 * Past that gate, hard-linking is safe against later mutation: each write takes a fresh monotonic
 * file id, and an update, delete, or in-place repair replaces or unlinks the path rather than
 * rewriting the inode.
 */

/** Directory holding all blob snapshots for a backup repository. */
export function blobsRootDir(backupDir: string): string {
	return join(backupDir, 'blobs');
}

/** Directory holding a single backup id's blob snapshot. */
export function blobSnapshotDir(backupDir: string, backupId: number): string {
	return join(blobsRootDir(backupDir), String(backupId));
}

/**
 * Hard-link `src` to `dest`, falling back to a copy when the two are on different filesystems (or
 * the filesystem does not support additional hard links). Never creates a symlink. Returns false
 * when the source vanishes so the caller can substitute a marker for it. `counts.copied` is what a
 * caller on a latency budget needs: the fallback turns a constant-time clone into an O(bytes) one.
 */
async function linkOrCopy(src: string, dest: string, counts?: { copied: number }): Promise<boolean> {
	await mkdir(dirname(dest), { recursive: true });
	try {
		await link(src, dest);
	} catch (error: any) {
		if (error.code === 'ENOENT') {
			if (!existsSync(src)) return false; // vanished since it was classified
			throw error;
		}
		if (
			error.code === 'EXDEV' || // cross-device link
			error.code === 'EMLINK' || // link count exhausted
			error.code === 'EPERM' || // filesystem forbids hard links
			error.code === 'ENOTSUP' ||
			error.code === 'EOPNOTSUPP'
		) {
			try {
				await copyFile(src, dest);
			} catch (copyError: any) {
				if (copyError.code === 'ENOENT') return false;
				throw copyError;
			}
			if (counts) counts.copied++;
			return true;
		}
		if (error.code === 'EEXIST') {
			await unlink(dest);
			return linkOrCopy(src, dest, counts);
		}
		throw error;
	}
	return true;
}

/** What a substituted marker says happened, so a branch clone doesn't report itself as a backup. */
export interface CaptureMarkerReasons {
	gone: string;
	pending: string;
}

const BACKUP_MARKER_REASONS: CaptureMarkerReasons = {
	gone: 'blob was deleted while this backup was being taken',
	pending: 'blob was not yet complete when this backup was taken',
};

export async function* walkBlobFiles(root: string): AsyncGenerator<string> {
	const stack: string[] = [root];
	while (stack.length > 0) {
		const dir = stack.pop() as string;
		let entries;
		try {
			entries = await readdir(dir, { withFileTypes: true });
		} catch (error: any) {
			if (error.code === 'ENOENT') continue;
			throw error;
		}
		for (const entry of entries) {
			const path = join(dir, entry.name);
			if (entry.isDirectory()) stack.push(path);
			else if (entry.isFile()) yield path;
		}
	}
}

/** Put one blob file into the destination, returning how the entry was captured. */
async function captureBlobFile(
	srcPath: string,
	destPath: string,
	reasons: CaptureMarkerReasons = BACKUP_MARKER_REASONS,
	counts?: { copied: number }
): Promise<BlobCaptureDisposition> {
	let disposition: BlobCaptureDisposition;
	try {
		disposition = await classifyBlobFileForCapture(srcPath);
	} catch (error) {
		// This rethrow is unverified: only the membership of SYSTEMIC_IO_ERRORS is tested, because
		// reaching it needs a real host-level fault no test here can produce.
		if (isSystemicIoError(error)) throw error;
		// Fall back to what this walk did before it classified anything. `link()` needs no read permission
		// on the source, so a blob this failed to *read* may still be perfectly capturable; substituting
		// here would turn an unreadable-but-valid root into a backup of nothing but stubs.
		logger.warn(`Could not verify blob ${srcPath} for snapshot; capturing it unverified`, error);
		disposition = 'capture';
	}
	if (disposition === 'skip') return disposition;
	if (disposition === 'capture') {
		if (await linkOrCopy(srcPath, destPath, counts)) return disposition;
		disposition = 'gone';
	}
	await mkdir(dirname(destPath), { recursive: true });
	await writeFile(destPath, createCaptureMarker(disposition, disposition === 'gone' ? reasons.gone : reasons.pending));
	return disposition;
}

/**
 * Recursively copy every file under `srcRoot` into `destRoot` (hard-link-else-copy), preserving the
 * relative directory structure. Missing `srcRoot` is a no-op (a database with no blobs yet).
 *
 * `classify` substitutes a marker for a file that is mid-write or already gone, so the destination
 * fails loudly on that blob rather than carrying a truncated one. It belongs to the capture direction
 * only; restore must replace exactly what the snapshot holds.
 *
 * Also used by branch materialization (harper#644), which clones a base's blob roots into the
 * branch's own so the OS inode refcount does the reference counting. Its walk runs inside a window
 * other threads wait on, which is what `onProgress` is for.
 */
export async function copyTree(
	srcRoot: string,
	destRoot: string,
	classify = false,
	reasons?: CaptureMarkerReasons,
	onProgress?: () => void
): Promise<{ substituted: number; captured: number; copied: number }> {
	const counts = { substituted: 0, captured: 0, copied: 0 };
	for await (const srcPath of walkBlobFiles(srcRoot)) {
		const destPath = join(destRoot, relative(srcRoot, srcPath));
		if (classify) {
			const disposition = await captureBlobFile(srcPath, destPath, reasons, counts);
			if (disposition === 'pending' || disposition === 'gone') counts.substituted++;
			else if (disposition === 'capture') counts.captured++;
		} else {
			await linkOrCopy(srcPath, destPath, counts);
		}
		onProgress?.();
	}
	return counts;
}

/**
 * Copy every blob root into `destDir` as `<rootIndex>/<relpath>`, hard-linking where possible.
 * Writes to a temporary sibling and atomically renames into place so a run that fails mid-copy never
 * leaves a partial directory a later restore would trust, and replaces any pre-existing `destDir`.
 * Shared by managed-backup snapshots and `copy-db`'s standalone blob copy (harper#2048).
 */
export async function copyBlobRootsByIndex(destDir: string, blobRoots: string[]): Promise<void> {
	const tempDir = destDir + '.tmp';
	await rm(tempDir, { recursive: true, force: true });
	await mkdir(tempDir, { recursive: true });
	try {
		let substituted = 0;
		let captured = 0;
		for (let index = 0; index < blobRoots.length; index++) {
			const counts = await copyTree(blobRoots[index], join(tempDir, String(index)), true);
			substituted += counts.substituted;
			captured += counts.captured;
		}
		if (substituted > 0) {
			logger.warn(
				`Blob copy into ${destDir} substituted ${substituted} of ${substituted + captured} blob ` +
					`file(s) with PENDING or ERROR markers because they were not capturable whole.`
			);
		}
		await rm(destDir, { recursive: true, force: true });
		await rename(tempDir, destDir);
	} catch (error) {
		await rm(tempDir, { recursive: true, force: true }).catch(() => {});
		throw error;
	}
}

/**
 * Snapshot a database's blob roots into a backup's blob directory. Overwrites any pre-existing
 * snapshot for the same id (create_backup always produces a fresh id, so this only matters on a
 * retried offline run).
 */
export async function snapshotBlobs(backupDir: string, backupId: number, blobRoots: string[]): Promise<void> {
	await copyBlobRootsByIndex(blobSnapshotDir(backupDir, backupId), blobRoots);
	await writeBlobsReadme(backupDir, blobRoots);
}

/**
 * Build the `blobs/README.md` documenting the blob snapshot layout, so an operator inspecting or
 * hand-recovering a backup can decode the numeric directories. Three variants:
 * - `managed` (default): a create_backup repository, where snapshots are keyed by backup id
 *   (`<backupId>/<rootIndex>/…`) and restore is automatic via `restore_backup`.
 * - `archive`: a downloaded `get_backup` tar, which holds a single snapshot with no backup-id level
 *   (`<rootIndex>/…`) and is restored by extracting the files back into the roots.
 * - `copy`: the companion directory `copy-db` writes beside a database copy, restored by hand.
 */
export function blobsReadmeContent(
	blobRoots: string[],
	{ variant = 'managed' }: { variant?: 'managed' | 'archive' | 'copy' } = {}
): string {
	const rootMapping =
		blobRoots.length > 0 ? blobRoots.map((root, index) => `      ${index} -> ${root}`).join('\n') : '      (none)';
	const layout =
		variant === 'managed'
			? '<backupId>/<rootIndex>/<shard1>/<shard2>/<fileId>'
			: '<rootIndex>/<shard1>/<shard2>/<fileId>';
	const intro =
		variant === 'copy'
			? `This directory holds the file-backed blobs of a \`copy-db\` database copy; the database file itself
is the sibling \`.mdb\` this directory is named after. Blobs are addressed by database NAME and the
configured blob roots — never by the database file's path — so a copy is only restorable with these
files: put each \`<rootIndex>/\` tree into the matching blob root of whatever database name you
restore the copy as (mapping below).`
			: variant === 'archive'
				? `This directory holds this database's file-backed blobs within a downloaded \`get_backup\` archive.
To restore them, extract each \`<rootIndex>/\` tree back into the matching blob root (see the mapping
below and ../README.md).`
				: `This directory holds point-in-time snapshots of this database's file-backed blobs, captured
alongside each RocksDB managed backup. You do not restore these by hand — \`restore_backup\` puts
them back automatically (see ../README.md); this file just documents the layout.`;
	const backupIdBullet =
		variant === 'managed'
			? `- **<backupId>** matches the RocksDB backup id (\`harper list_backups\`). Each id is a full,
  independent snapshot (not incremental).
`
			: '';
	return `# Harper blob snapshots

${intro}

## Directory layout

    ${layout}

${backupIdBullet}- **<rootIndex>** is which of the database's blob roots the file came from — the index into
  \`storage.blobPaths[n]\`. When \`storage.blobPaths\` is not configured there is a single default root
  (\`<rootPath>/blobs/<db>\`) at index 0. Current mapping:

${rootMapping}

- **<shard1>/<shard2>/<fileId>** is Harper's on-disk blob layout, copied verbatim from the live
  root: the hex blob file id split into two directory levels plus the file itself (keeping roughly
  4096 entries per directory). E.g. a blob with id \`0x12345678\` lives at \`12/345/678\`; a short id
  like \`0xc1a\` lives at \`0/0/c1a\`.

Complete blobs are hard links to the live blobs when the destination is on the same filesystem, and
copies otherwise. A blob that was not capturable whole is stored as a marker instead: header type
\`0xfe\` is retryable (PENDING), while \`0xff\` is terminal (ERROR). The marker preserves the file id
but does not contain the original blob bytes.
`;
}

/**
 * Write the `blobs/README.md` into a managed backup's `blobs/` directory. Best-effort: a failure to
 * write the doc must not fail an otherwise-successful backup.
 */
export async function writeBlobsReadme(backupDir: string, blobRoots: string[]): Promise<void> {
	try {
		await writeFile(join(blobsRootDir(backupDir), 'README.md'), blobsReadmeContent(blobRoots));
	} catch (error) {
		logger.warn(`Failed to write blob snapshot README in ${backupDir}: ${(error as Error).message}`);
	}
}

/** The blob-root indices present in a snapshot (sorted); [] when the backup has no blob snapshot. */
async function snapshotRootIndices(snapshotDir: string): Promise<number[]> {
	if (!existsSync(snapshotDir)) return [];
	return (await readdir(snapshotDir, { withFileTypes: true }))
		.filter((entry) => entry.isDirectory() && /^\d+$/.test(entry.name))
		.map((entry) => Number(entry.name))
		.sort((a, b) => a - b);
}

/**
 * Reject (before any destructive step) a restore whose source had more blob roots than the database
 * is currently configured with. File-backed blob references persist their `storageIndex`, so a record
 * written under root index 1 keeps resolving through `blobRoots[1]`; collapsing the out-of-range index
 * onto another root would preserve the bytes at the wrong address and the restore would "succeed"
 * while reads of those blobs fail. The operator must reconcile `storage.blobPaths` to at least as many
 * roots as the backup before restoring. Callers invoke this ahead of the engine restore so a mismatch
 * never purges the database.
 *
 * An engine-only backup made before its manifest recorded the count says 0, or has no `producer`:
 * unknown, and admitted.
 */
export async function assertBlobSnapshotRestorable(
	backupDir: string,
	backupId: number,
	blobRoots: string[],
	manifest?: Pick<BackupManifest, 'blobs' | 'producer'>
): Promise<void> {
	const indices = await snapshotRootIndices(blobSnapshotDir(backupDir, backupId));
	let sourceRoots = indices.length > 0 ? indices[indices.length - 1] + 1 : 0;
	// the apply step treats any falsy `blobs` as engine-only, so admission must too
	const producer = manifest && !manifest.blobs ? manifest.producer : undefined;
	const recorded = producer ? producer.blob_root_count : 0;
	if (!(Number.isSafeInteger(recorded) && recorded >= 0)) {
		throw new ClientError(`Cannot restore backup ${backupId}: its manifest has no valid 'blob_root_count'`);
	}
	const engineOnly = recorded > sourceRoots;
	if (engineOnly) sourceRoots = recorded;
	if (sourceRoots > blobRoots.length) {
		throw new ClientError(
			`Cannot restore backup ${backupId}: ${engineOnly ? 'its database had' : 'it captured'} ${sourceRoots} blob root(s) but the database is now configured with ${blobRoots.length}. ` +
				`Blob references persist their root index, so restoring would mis-address blobs — set 'storage.blobPaths' to at least ${sourceRoots} root(s) before restoring.`
		);
	}
}

/**
 * Refuse an engine-only restore unless the operator has accepted the mixed result.
 *
 * Restoring engine files without the matching blobs produces a mixed generation: records rolled back
 * to the backup point, addressing whichever blobs the roots happen to hold. Either:
 *
 * 1. Blobs are present now, so a restored record can resolve onto a blob that no longer belongs to it,
 *    or onto nothing at all if the blob it referenced was deleted since the backup point.
 * 2. The roots are empty -- a brand-new target database's always are -- so every reference is missing,
 *    which the proof refuses unless `accept_unverified_blobs`. The blob id counter, which `getNextFileId`
 *    (`resources/blob.ts`) seeds from the files in the roots, would then hand out ids the restored
 *    records already reference, so the proof raises the blob file id floor above them.
 *
 * Purging the roots instead is not the answer -- that strips blobs the restored records still
 * reference -- so the operator has to choose, and the choice is recorded.
 */
export function assertEngineOnlyRestoreAllowed(
	databaseName: string,
	{ backupHasBlobs, allowEngineOnly }: { backupHasBlobs: boolean; allowEngineOnly: boolean }
): void {
	// Strictly true, not merely truthy: a manifest is on-disk data, and a corrupt `blobs` value must not
	// be read as "this backup has blobs" and waved past the guard.
	if (backupHasBlobs === true || allowEngineOnly === true) return;
	// Decided from the manifest alone. Walking the destination to tailor the message would turn a
	// deterministic 400 into a traversal that can be slow or fail outright (EACCES on an unreadable
	// root), for wording -- and both hazards are worth stating anyway, since the operator who passes
	// the opt-in is accepting whichever one applies.
	throw new ClientError(
		`Cannot restore an engine-only backup over database '${databaseName}': the backup captured no blobs, so the restored records would address whichever blobs are on disk now. ` +
			`If the database still has blob files, a record can resolve to a blob that no longer belongs to it; if it has none, as a new target database has none, every record's blob is missing, and the restore fails unless accept_unverified_blobs is passed too. ` +
			`Restore a backup that includes blobs, or pass 'allow_engine_only' to accept the mixed result.`
	);
}

/**
 * Restore a backup's blob snapshot back into the database's blob roots. Each root is purged and
 * rewritten from `blobs/<backupId>/<rootIndex>/` so the restored blob set matches the backup exactly
 * (a newer blob written after the backup is removed, mirroring the engine's `purgeAllFiles` restore).
 *
 * A backup created with blobs excluded (or an older backup that predates blob snapshots) has no
 * snapshot directory: in that case the live blob roots are left untouched and a warning is logged,
 * since purging them would strip blobs the restored records may still reference. A restore only
 * reaches that state when the operator accepted it with `allow_engine_only`
 * (`assertEngineOnlyRestoreAllowed` refuses otherwise, whatever the destination roots hold). Roots are restored by index into the *same* configured root;
 * an incompatible root count is rejected up front (see `assertBlobSnapshotRestorable`) rather than
 * collapsed, so blobs are never mis-addressed.
 */
export async function restoreBlobSnapshot(
	backupDir: string,
	backupId: number,
	databaseName: string,
	blobRoots: string[],
	{ durable = false, targetDatabase = databaseName }: { durable?: boolean; targetDatabase?: string } = {}
): Promise<void> {
	const snapshotDir = blobSnapshotDir(backupDir, backupId);
	if (!existsSync(snapshotDir)) {
		logger.warn(
			`Backup ${backupId} of database '${databaseName}' has no blob snapshot; leaving existing blob files in place (this backup did not include blobs)`
		);
		return;
	}
	// defense in depth: the restore flow pre-checks before the engine restore, but re-validate here
	// so this function never mis-addresses blobs regardless of caller
	await assertBlobSnapshotRestorable(backupDir, backupId, blobRoots);
	await assertBlobRootsReplaceable(targetDatabase, blobRoots);
	const indexDirs = await snapshotRootIndices(snapshotDir);
	// purge every current blob root first so nothing newer than the backup survives the restore
	for (const root of blobRoots) {
		await rm(root, { recursive: true, force: true });
	}
	for (const index of indexDirs) {
		const existing = nearestExistingAncestor(blobRoots[index]);
		await copyTree(join(snapshotDir, String(index)), blobRoots[index]);
		if (durable) await fsyncTree(blobRoots[index], existing);
	}
}

/** The closest ancestor of `path` that exists now; what a copy into `path` creates lies below it. */
export function nearestExistingAncestor(path: string): string {
	let ancestor = dirname(path);
	while (!existsSync(ancestor) && dirname(ancestor) !== ancestor) ancestor = dirname(ancestor);
	return ancestor;
}

/**
 * Refuses, with 409 and before a managed restore replaces anything, a destination it would mishandle
 * (harper#5613). Pass the paths the apply step writes, and no blob roots when it leaves them in place.
 * A live link at the database directory is followed, as the engine's purge empties it in place.
 */
export async function assertRestoreDestinationsUsable(
	databaseName: string,
	databaseDir: string,
	blobRoots: string[]
): Promise<void> {
	const path = withoutTrailingSeparator(databaseDir);
	const entry = await lstatIfPresent(path);
	const target = entry?.isSymbolicLink() ? await resolvedKind(path) : undefined;
	if (target ? target !== 'directory' : entry && !entry.isDirectory()) {
		throw new ClientError(
			`Cannot restore database '${databaseName}' while its database directory ${path} is ${await describeEntry(path, entry, target)}: the restore would remove the database's files and then fail to write the backup's. ${target ? 'Restore what the link points to, or remove the link' : 'Move it aside'}, then retry.`,
			409
		);
	}
	if (!entry) await assertCreatableBelow(databaseName, path, 'database directory');
	await assertBlobRootsReplaceable(databaseName, blobRoots);
}

async function assertBlobRootsReplaceable(databaseName: string, blobRoots: string[]): Promise<void> {
	for (const root of blobRoots.map(withoutTrailingSeparator)) {
		const entry = await lstatIfPresent(root);
		if (entry?.isSymbolicLink()) {
			throw new ClientError(
				`Cannot restore database '${databaseName}' while its blob path ${root} is a symbolic link${await describeLink(root)}: the restore replaces each blob path's directory, which would replace the link rather than what it points to, leaving the old blobs there and the restored ones beside the link. Replace the link with the directory itself, or remove a link whose target is gone, then retry.`,
				409
			);
		}
		if (entry && !entry.isDirectory()) {
			throw new ClientError(
				`Cannot restore database '${databaseName}' while its blob path ${root} is not a directory: the restore would fail after it began replacing the database. Move it aside, then retry.`,
				409
			);
		}
		if (!entry) await assertCreatableBelow(databaseName, root, 'blob path');
	}
}

/**
 * A trailing separator makes lstat follow a final link. `resolve` would also fold a `..` that follows
 * a link, which the filesystem does not, and check another path than the one the restore writes.
 */
function withoutTrailingSeparator(path: string): string {
	const { root } = parse(path);
	let end = path.length;
	while (end > root.length && (path[end - 1] === '/' || path[end - 1] === sep)) end--;
	return path.slice(0, end);
}

async function assertCreatableBelow(databaseName: string, path: string, role: string): Promise<void> {
	let ancestor = dirname(path);
	let entry = await lstatIfPresent(ancestor);
	while (!entry && dirname(ancestor) !== ancestor) {
		ancestor = dirname(ancestor);
		entry = await lstatIfPresent(ancestor);
	}
	const target = await resolvedKind(ancestor);
	if (target === 'directory') return;
	// with no entry the walk reached a root that is gone, as a Windows drive whose volume was lost
	const remedy = !entry
		? 'Reconnect its volume'
		: entry.isSymbolicLink()
			? 'Restore what it points to'
			: 'Move it aside';
	throw new ClientError(
		`Cannot restore database '${databaseName}' while ${ancestor}, where its ${role} ${path} would be created, is ${await describeEntry(ancestor, entry, target)}: the restore would fail after it began replacing the database. ${remedy}, or correct storage.path or storage.blobPaths, then retry.`,
		409
	);
}

/** Absent includes a path under a file or through a link loop, so the ancestor walk reaches and names it. */
async function lstatIfPresent(path: string) {
	try {
		return await lstat(path);
	} catch (error) {
		if (error.code === 'ENOENT' || error.code === 'ENOTDIR' || error.code === 'ELOOP') return undefined;
		throw error;
	}
}

type ResolvedKind = 'directory' | 'missing' | 'other';

async function resolvedKind(path: string): Promise<ResolvedKind> {
	try {
		return (await stat(path)).isDirectory() ? 'directory' : 'other';
	} catch (error) {
		if (error.code === 'ENOENT') return 'missing';
		if (error.code === 'ENOTDIR' || error.code === 'ELOOP') return 'other';
		throw error;
	}
}

/** Describes from what was already read: following a link again could wait on a stalled mount. */
async function describeEntry(
	path: string,
	entry: Awaited<ReturnType<typeof lstat>> | undefined,
	target?: ResolvedKind
): Promise<string> {
	if (!entry) return 'missing';
	return entry.isSymbolicLink() ? `a symbolic link${await describeLink(path, target)}` : 'not a directory';
}

async function describeLink(path: string, target?: ResolvedKind): Promise<string> {
	try {
		const described = ` to ${JSON.stringify(await readlink(path))}`;
		return target === 'missing' ? `${described}, which does not exist` : described;
	} catch {
		// only the description is lost (a link removed since); the lstat decided the refusal
		return '';
	}
}

/**
 * Flush every file under `root`, every directory holding one, and the ancestors of `root` up to and
 * including `through` — the ones the copy created, plus the entry that names them — so a restore that
 * is about to be declared committed cannot outlive its blobs across a power loss. Asynchronous: a job
 * worker runs it on a large snapshot and must keep answering restore broadcasts meanwhile.
 */
export async function fsyncTree(root: string, through: string = dirname(root)): Promise<void> {
	if (!existsSync(root)) return;
	const directories: string[] = [];
	const visit = async (directory: string) => {
		directories.push(directory);
		for (const entry of await readdir(directory, { withFileTypes: true })) {
			const path = join(directory, entry.name);
			if (entry.isDirectory()) await visit(path);
			else if (entry.isFile()) await fsyncPath(path);
		}
	};
	await visit(root);
	// children before parents, so each directory's entry is flushed after what it names
	for (const directory of directories.reverse()) await fsyncDirectoryAsync(directory);
	for (let ancestor = dirname(root); ; ancestor = dirname(ancestor)) {
		await fsyncDirectoryAsync(ancestor);
		if (ancestor === through || dirname(ancestor) === ancestor) break;
	}
}

async function fsyncPath(path: string): Promise<void> {
	let handle;
	try {
		handle = await open(path, 'r');
	} catch (error) {
		if (isUnsupportedSyncError(error)) return;
		throw error;
	}
	try {
		await handle.sync();
	} catch (error) {
		if (!isUnsupportedSyncError(error)) throw error;
	} finally {
		await handle.close();
	}
}

/**
 * Remove the blob snapshot for a single backup id (paired with `backups.delete`). Best-effort:
 * a missing snapshot directory is fine.
 */
export async function deleteBlobSnapshot(backupDir: string, backupId: number): Promise<void> {
	await rm(blobSnapshotDir(backupDir, backupId), { recursive: true, force: true });
}

/**
 * Remove blob snapshots for every backup id not in `keepIds` (paired with `backups.purge`, which
 * reference-counts and removes the engine files; blob snapshots are full per-id copies, so they are
 * simply deleted). Given the ids that survive the purge, this deletes the rest.
 */
export async function purgeBlobSnapshots(backupDir: string, keepIds: Set<number>): Promise<void> {
	const root = blobsRootDir(backupDir);
	if (!existsSync(root)) return;
	for (const entry of await readdir(root, { withFileTypes: true })) {
		if (!entry.isDirectory() || !/^\d+$/.test(entry.name)) continue;
		if (keepIds.has(Number(entry.name))) continue;
		await rm(join(root, entry.name), { recursive: true, force: true });
	}
}
