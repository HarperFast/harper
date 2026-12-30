/**
 * Where an archive restore stages what it extracts, and how a staged area becomes the live database.
 * Every destination — the database directory and each blob root — gets a staged part in a reserved
 * `` `restore` `` directory beside it, on the same filesystem, so installing it is a rename and the
 * bytes are written once. The area's `staged.json` is written last; until it exists the area is still
 * being written. The rules are in dataLayer/DESIGN.md.
 */
import { randomUUID } from 'node:crypto';
import {
	accessSync,
	constants as fsConstants,
	existsSync,
	lstatSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	readlinkSync,
	realpathSync,
	renameSync,
	rmdirSync,
	rmSync,
	statSync,
} from 'node:fs';
import { lstat, readdir, readFile, stat, statfs } from 'node:fs/promises';
import { basename, dirname, extname, join, relative, resolve, sep } from 'node:path';
import { threadId } from 'node:worker_threads';
import { ClientError, ServerError } from '../utility/errors/hdbError.ts';
import { HTTP_STATUS_CODES } from '../utility/errors/commonErrors.ts';
import { fsyncDirectory, pathPresent, writeFileDurably } from '../utility/durableFile.ts';
import { get as envGet, getHdbBasePath } from '../utility/environment/environmentManager.ts';
import { CONFIG_PARAMS } from '../utility/hdbTerms.ts';
import logger from '../utility/logging/harper_logger.ts';
import { processIncarnation } from '../server/threads/processIncarnation.ts';
import {
	getQuotaStatus,
	getStorageSpaceStats,
	isFreshQuotaStatus,
	isWithinQuotaRoot,
	QUOTA_STATUS_MAX_AGE_MS,
	quotaStatusPath,
	type QuotaStatusData,
} from '../server/storageReclamation.ts';
import { databaseRoots } from '../resources/databases.ts';
import { getBlobPathsForDatabaseName, rimrafSteadily } from '../resources/blob.ts';
import { nearestExistingAncestor } from './blobBackup.ts';
import { RESTORE_META_DIR, RESTORING_MARKER_SUFFIX, restoreMetaDir, restoreMetaKey } from './restoreMarker.ts';
import { RESTORE_RECEIPT_SUFFIX, readRestoreReceiptFile, type RestoreReceiptRead } from './restoreReceipt.ts';
import {
	ARCHIVE_MANIFEST_ENTRY,
	assertArchiveRestorable,
	type BackupArchiveManifest,
} from './backupArchiveManifest.ts';
import type { ArchiveRouter, EntryDestination } from './archiveExtraction.ts';

export const STAGED_SUFFIX = '.staged';
const STAGED_RECORD = 'staged.json';
const STAGED_RECORD_TEMP = 'staged.json.tmp';
const STAGED_RECORD_VERSION = 1;
const CHARGE_SUFFIX = '.charge';
const ENGINE_PART = 'db';
const BLOB_PART = 'blobs';
const PREVIOUS = 'previous';
const STAGING_ID_PATTERN = /^([0-9a-f]+)-(\d+)-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const CANONICAL_INDEX = /^(0|[1-9]\d{0,5})$/;
const MIN_RESERVE_BYTES = 1024 ** 3;
const RESERVE_RATIO = 0.05;

interface StagedPart {
	kind: 'engine' | 'blobs';
	/** The blob root's position in `storage.blobPaths`, which a record's blob reference persists. */
	index?: number;
	staged: string;
	destination: string;
	/** Where the replaced generation goes: inside this part's own area, so the move never crosses a filesystem. */
	previous: string;
	/**
	 * Of the staged directory, which a rename keeps: what proves the part was installed, with the
	 * filesystem compared live (`installedHere`), since a device number can change across a reboot or
	 * remount, which is when a resume needs this.
	 */
	ino?: string;
}

export interface StagedRecord {
	version: number;
	staging_id: string;
	database: string;
	state: 'extracted' | 'proven';
	restored_from: string;
	archive: {
		sha256: string;
		bytes: number;
		inflated_bytes: number;
		entries: number;
		files: number;
		payload_bytes: number;
		/** The payload written under the storage quota's root, which is what the record charges the quota. */
		quota_bytes: number;
	};
	manifest: BackupArchiveManifest | null;
	/** Installed alone, over the blob roots already here: see `isEngineOnly`. */
	engine_only: boolean;
	waived: string[];
	parts: StagedPart[];
	generation?: { id: string; epoch: number };
	evidence?: Record<string, unknown>;
	/** `[time, bytes]`: by that time, the writes of that many `quota_bytes` had returned (`sampleQuotaWrites`). */
	quota_written?: [number, number][];
	created_at: number;
	proven_at?: number;
}

/**
 * An archive made with `exclude_blobs`, or one with no manifest admitted by `allow_engine_only`: its engine
 * part is installed alone, over the blob roots already here.
 */
export function isEngineOnly(record: Pick<StagedRecord, 'engine_only'>): boolean {
	return record.engine_only === true;
}

interface StagingPlan {
	stagingId: string;
	/** The engine part's area, which holds `staged.json`; the area a receipt names. */
	stagingDir: string;
	/** Every area, the engine's first; a blob root beside the database directory shares the engine's. */
	areas: string[];
	parts: StagedPart[];
}

/** Names the process and thread that created an area, so a sweep can tell from the path alone. */
export function mintStagingId(): string {
	return `${processIncarnation ?? '0'}-${threadId}-${randomUUID()}`;
}

function parseStagingId(id: string): { incarnation: string; threadId: number } | undefined {
	const match = STAGING_ID_PATTERN.exec(id);
	return match ? { incarnation: match[1], threadId: Number(match[2]) } : undefined;
}

function stagingArea(destination: string, key: string, stagingId: string): string {
	return join(dirname(destination), RESTORE_META_DIR, key + STAGED_SUFFIX, stagingId);
}

export function planStaging(databaseDir: string, blobRoots: string[], stagingId: string): StagingPlan {
	const key = restoreMetaKey(databaseDir);
	const stagingDir = join(restoreMetaDir(databaseDir), key + STAGED_SUFFIX, stagingId);
	const parts: StagedPart[] = [
		{
			kind: 'engine',
			staged: join(stagingDir, ENGINE_PART),
			destination: databaseDir,
			previous: join(stagingDir, PREVIOUS, ENGINE_PART),
		},
	];
	const areas = new Set([stagingDir]);
	blobRoots.forEach((root, index) => {
		const area = stagingArea(root, key, stagingId);
		areas.add(area);
		parts.push({
			kind: 'blobs',
			index,
			staged: join(area, BLOB_PART, String(index)),
			destination: root,
			previous: join(area, PREVIOUS, BLOB_PART, String(index)),
		});
	});
	return { stagingId, stagingDir, areas: [...areas], parts };
}

/** The legacy layout's marks: a `<name>.mdb` file beside the directory, or a directory of per-table LMDB files. */
function holdsLmdb(databaseDir: string): boolean {
	if (existsSync(`${databaseDir}.mdb`)) return true;
	if (!existsSync(databaseDir)) return false;
	if (!statSync(databaseDir).isDirectory()) return true;
	try {
		return readdirSync(databaseDir, { withFileTypes: true }).some(
			(entry) => entry.isFile() && extname(entry.name).toLowerCase() === '.mdb'
		);
	} catch {
		return false;
	}
}

/**
 * Refuses an LMDB destination: `get_backup` of an LMDB database is a database file, not this archive, and
 * installing RocksDB beside LMDB files would leave two engines claiming the name. Checked when the archive is
 * taken in and again before the swap, since such a file can appear in between, as while Harper is stopped.
 */
export function assertRocksDestination(databaseName: string, databaseDir: string): void {
	if (holdsLmdb(databaseDir)) {
		throw new ClientError(
			`Database '${databaseName}' uses the LMDB storage engine; restoring a get_backup archive requires a RocksDB database`
		);
	}
}

/** Of the entry itself, as a rename meets it: a link's own filesystem, not its target's. */
function deviceOf(path: string): number {
	return (lstatSync(path, { throwIfNoEntry: false }) ?? statSync(nearestExistingAncestor(path))).dev;
}

/**
 * The swap moves each destination aside and renames its staged part into place, so a destination at or
 * inside another would carry the other's newly installed part away after destruction had begun.
 */
function assertDestinationsApart(destinations: string[]): void {
	// through symlinks, as far as the path exists: two spellings of one directory are one destination
	const throughLinks = (path: string) => {
		const existing = existsSync(path) ? path : nearestExistingAncestor(path);
		return join(realpathSync(existing), relative(existing, path));
	};
	const resolved = destinations.map((destination) => resolve(destination));
	assertApart(resolved, resolved.map(throughLinks));
	// a link on the way, which resolving hides, is what a rename of the destination above it carries away
	assertApart(resolved, resolved);
	assertApart(
		resolved,
		resolved.map((path) => join(throughLinks(dirname(path)), basename(path)))
	);
}

function assertApart(names: string[], paths: string[]): void {
	for (const [index, path] of paths.entries()) {
		const at = paths.findIndex(
			(candidate, other) => other !== index && (candidate === path ? other > index : candidate.startsWith(path + sep))
		);
		if (at === -1) continue;
		throw new ClientError(
			`Cannot restore an archive while ${names[at]} is ${paths[at] === path ? 'also' : 'inside'} ${names[index]}: the restore installs the database directory and each blob path by renaming it, so each must be a directory of its own (storage.path, storage.blobPaths)`
		);
	}
}

/**
 * Creates every part empty; refuses, naming both paths, a part not on its destination's filesystem, and
 * destinations that overlap. A link at a blob root is refused once the archive is known to carry blobs
 * (`admitManifest`), since an engine-only restore never renames one.
 */
export function createStagingAreas(plan: StagingPlan): void {
	unlinkedEntry(plan.parts[0].destination);
	assertDestinationsApart(plan.parts.map((part) => part.destination));
	for (const part of plan.parts) {
		mkdirAgainstRemoval(part.staged);
		mkdirAgainstRemoval(dirname(part.previous));
		if (statSync(part.staged).dev !== deviceOf(part.destination)) {
			throw new ClientError(
				`Cannot stage the archive beside ${part.destination}: ${part.staged} is on another filesystem, and a restore installs by rename`
			);
		}
	}
}

/**
 * A settle removing an emptied `<key>.staged` directory holds no extraction lock, so it can remove the
 * parent between a recursive mkdir's creating it and creating the area inside it.
 */
function mkdirAgainstRemoval(path: string): void {
	for (let attempt = 1; ; attempt++) {
		try {
			mkdirSync(path, { recursive: true, mode: 0o700 });
			return;
		} catch (error: any) {
			if (error?.code !== 'ENOENT' || attempt === 3) throw error;
		}
	}
}

/** The `<key>.staged` directory holding an area, once its last area is gone. */
function removeEmptyStagedDir(stagedDir: string): void {
	if (!basename(stagedDir).endsWith(STAGED_SUFFIX)) return;
	try {
		rmdirSync(stagedDir);
	} catch (error: any) {
		// another area, or one an extraction is creating
		if (error?.code !== 'ENOENT' && error?.code !== 'ENOTEMPTY' && error?.code !== 'EEXIST') {
			logger.warn(`Could not remove the empty restore staging directory ${stagedDir}`, error);
		}
	}
}

/** One entry at a time, so deleting a large tree never starves the threadpool a serving thread uses. Never rejects. */
export async function removeStagingArea(areas: Iterable<string>): Promise<void> {
	// the area holding the record last: the others are found by it, and admission refuses while it exists
	const holdsRecord = (area: string) => Number(existsSync(join(area, STAGED_RECORD)));
	for (const area of [...areas].sort((a, b) => holdsRecord(a) - holdsRecord(b))) {
		try {
			const failures = await rimrafSteadily(area);
			if (failures.length > 0) throw new AggregateError(failures, `${failures.length} entries could not be removed`);
			removeEmptyStagedDir(dirname(area));
		} catch (error) {
			logger.warn(`Could not remove the restore staging area ${area}; the next startup removes it`, error);
		}
	}
}

/**
 * Every area a receipt's staged archive may occupy, the engine's last, since it holds the record the
 * others are found by; where the record is gone, the areas current configuration would have used.
 */
export function stagedAreasOfReceipt(receipt: {
	staging_dir?: string;
	database: string;
	database_path: string;
}): string[] {
	if (!receipt.staging_dir) return [];
	let areas: string[];
	try {
		areas = stagedAreas(readStagedRecord(receipt.staging_dir));
	} catch {
		areas = planStaging(
			receipt.database_path,
			getBlobPathsForDatabaseName(receipt.database),
			basename(receipt.staging_dir)
		).areas;
	}
	return [...areas.filter((area) => area !== receipt.staging_dir), receipt.staging_dir];
}

export function stagedAreas(record: Pick<StagedRecord, 'parts'>): string[] {
	return [
		...new Set(
			record.parts.map((part) => (part.kind === 'engine' ? dirname(part.staged) : dirname(dirname(part.staged))))
		),
	];
}

/**
 * The bytes under the quota's root, written since the report measured usage (`measuredAt`), that it cannot
 * count; all of them when there is no report. An archive is charged from its `staged.json`, or from the same
 * record where `keepInstalledCharge` moved it, less what its samples show was written before the
 * measurement. An archive with neither, left by a removal or extraction that failed, is charged by its
 * files (`writtenSince`). A record that is there and cannot be read refuses the admission while it is young
 * enough to charge anything.
 */
async function stagedSinceReport(measuredAt: number | undefined, plan: StagingPlan): Promise<number> {
	const locations = new Set(
		[...databaseRoots(), ...configuredBlobPaths()].map((path) => join(resolve(path), RESTORE_META_DIR))
	);
	// by staging id: an installed archive has its charge and its area until the area is removed
	const charges = new Map<string, number>();
	const recorded = new Set<string>();
	const areasOf = new Map<string, string[]>();
	const count = async (id: string, file: string) => {
		if (id === plan.stagingId) return;
		let text: string;
		try {
			text = await readFile(file, 'utf8');
		} catch (error: any) {
			if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') return;
			recorded.add(id);
			let old = false;
			try {
				old = (await stat(file)).mtimeMs < oldestChargeThatMatters();
			} catch {
				// its age is unknown too
			}
			if (old) return;
			throw unreadForQuota(file, error);
		}
		let record: any;
		try {
			record = JSON.parse(text);
		} catch {
			return;
		}
		const bytes = record?.archive?.quota_bytes;
		if (!Number.isFinite(bytes) || bytes < 0) return;
		recorded.add(id);
		if (bytes === 0) return;
		if (measuredAt === undefined) charges.set(id, bytes);
		else if (!measuredAfter(record, measuredAt)) charges.set(id, bytes - writtenBy(record, bytes, measuredAt));
	};
	for (const location of locations) {
		for (const name of await listDirAsync(location)) {
			if (!name.endsWith(STAGED_SUFFIX)) continue;
			for (const id of await listDirAsync(join(location, name))) {
				const area = join(location, name, id);
				areasOf.set(id, [...(areasOf.get(id) ?? []), area]);
				await count(id, join(area, STAGED_RECORD));
			}
		}
	}
	// listed after the areas are read: a record gone from its area under that read was moved here first
	for (const location of locations) {
		for (const name of await listDirAsync(location)) {
			if (name.endsWith(CHARGE_SUFFIX)) await count(name.slice(0, -CHARGE_SUFFIX.length), join(location, name));
		}
	}
	const walked = new Set<string>();
	for (const [id, areas] of areasOf) {
		if (id === plan.stagingId || recorded.has(id)) continue;
		let bytes = 0;
		for (const area of areas) {
			const identity = await directoryIdentity(area);
			if (!identity || walked.has(identity) || !(await isWithinQuotaRoot(area))) continue;
			walked.add(identity);
			bytes += await writtenSince(area, measuredAt);
		}
		if (bytes > 0) charges.set(id, bytes);
	}
	let total = 0;
	for (const bytes of charges.values()) total += bytes;
	return total;
}

/**
 * The record's samples when every one is valid, neither their times nor their bytes ever decrease, and
 * none is later than `created_at`, which extraction stamps after its last sample; undefined otherwise:
 * a clock that stepped back leaves no order to trust. A record with no samples has none to distrust.
 */
function trustedSamples(record: any, quotaBytes: number): [number, number][] | undefined {
	const samples = record.quota_written ?? [];
	if (!Array.isArray(samples)) return undefined;
	let lastAt = -Infinity;
	let lastBytes = 0;
	for (const sample of samples) {
		if (!Array.isArray(sample)) return undefined;
		const [at, bytes] = sample;
		if (!Number.isFinite(at) || !Number.isFinite(bytes) || at < lastAt || bytes < lastBytes || bytes > quotaBytes)
			return undefined;
		lastAt = at;
		lastBytes = bytes;
	}
	return lastAt > record.created_at ? undefined : samples;
}

/** Whether the report measured after the whole archive was written, so it counts all of it. */
function measuredAfter(record: any, measuredAt: number): boolean {
	return (
		Number.isFinite(record.created_at) &&
		record.created_at < measuredAt &&
		trustedSamples(record, record.archive?.quota_bytes) !== undefined
	);
}

/** Of `quota_bytes`, what the record's samples show was written before `measuredAt`; 0 unless they are trusted. */
function writtenBy(record: any, quotaBytes: number, measuredAt: number): number {
	let written = 0;
	for (const [at, bytes] of trustedSamples(record, quotaBytes) ?? []) if (at < measuredAt) written = bytes;
	return written;
}

/**
 * A write stamps a file's time before its blocks are allocated, so a file last written up to this long
 * before a report measured may hold bytes the report did not count.
 */
const WRITE_SETTLE_MS = 60 * 1000;

/**
 * The size of every file under `directory` last written since `measuredAt` (less the settle margin), which
 * the report could not count; every file when there is none. A file written before then was counted, wherever
 * it has moved since, since the quota counts the owner's files and a rename keeps the time; nothing Harper
 * stages sets a file's time.
 */
async function writtenSince(directory: string, measuredAt: number | undefined): Promise<number> {
	let bytes = 0;
	for (const name of await listDirAsync(directory)) {
		const path = join(directory, name);
		let stats;
		try {
			stats = await lstat(path);
		} catch (error: any) {
			if (error?.code === 'ENOENT') continue;
			throw unreadForQuota(path, error);
		}
		if (stats.isDirectory()) bytes += await writtenSince(path, measuredAt);
		else if (stats.isFile() && !(stats.mtimeMs < measuredAt! - WRITE_SETTLE_MS)) bytes += stats.size;
	}
	return bytes;
}

async function directoryIdentity(path: string): Promise<string | undefined> {
	try {
		const stats = await lstat(path, { bigint: true });
		return stats.isDirectory() ? `${stats.dev}:${stats.ino}` : undefined;
	} catch (error: any) {
		if (error?.code === 'ENOENT') return undefined;
		throw unreadForQuota(path, error);
	}
}

/**
 * host-manager measures usage when its sweep starts and stamps `updatedAt` as it writes each instance's
 * report, which can be most of a sweep later, so without its `measuredAt` a report counts only an archive
 * this much older than it.
 */
export const QUOTA_REPORT_LAG_MS = 2 * 60 * 1000;

/** How long before its `updatedAt` a report may say it measured; charges and samples are kept that long. */
const QUOTA_MEASUREMENT_MAX_LAG_MS = QUOTA_STATUS_MAX_AGE_MS;

/**
 * When a fresh quota report measured usage, at the earliest; undefined without one, or when its own
 * `measuredAt` is not a time `QUOTA_MEASUREMENT_MAX_LAG_MS` allows, so that everything stays charged.
 */
function quotaMeasuredAt(status: QuotaStatusData | null | undefined): number | undefined {
	if (!isFreshQuotaStatus(status)) return undefined;
	const { measuredAt, updatedAt } = status;
	if (measuredAt == null) return updatedAt - QUOTA_REPORT_LAG_MS;
	return typeof measuredAt === 'number' &&
		measuredAt >= updatedAt - QUOTA_MEASUREMENT_MAX_LAG_MS &&
		measuredAt <= updatedAt
		? measuredAt
		: undefined;
}

const QUOTA_SAMPLE_INTERVAL_MS = 1000;

/**
 * Samples, once a second and once more when stopped, how many bytes under the quota's root an extraction's
 * writes have completed, for its record's `quota_written`: the samples a report still read could need, and
 * the last one before them.
 */
export function sampleQuotaWrites(completed: () => number): { samples: [number, number][]; stop: () => void } {
	const samples: [number, number][] = [];
	const sample = () => {
		// read before the time it is stamped with, so the writes had returned by then
		const bytes = completed();
		const at = Date.now();
		if (bytes > (samples.at(-1)?.[1] ?? 0)) samples.push([at, bytes]);
		while (samples.length > 1 && samples[1][0] < oldestChargeThatMatters()) samples.shift();
	};
	const timer = setInterval(sample, QUOTA_SAMPLE_INTERVAL_MS);
	timer.unref();
	return {
		samples,
		stop: () => {
			clearInterval(timer);
			sample();
		},
	};
}

/** Any report still read measured after an archive this old, so a charge that old charges nothing. */
function oldestChargeThatMatters(): number {
	return Date.now() - QUOTA_STATUS_MAX_AGE_MS - Math.max(QUOTA_REPORT_LAG_MS, QUOTA_MEASUREMENT_MAX_LAG_MS);
}

/**
 * Undefined when the file is absent or is not JSON, either of which charges nothing. Throws when it
 * could not be read, which says nothing about what it holds.
 */
function readJsonIfPresent(file: string): any {
	let text: string;
	try {
		text = readFileSync(file, 'utf8');
	} catch (error: any) {
		if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') return undefined;
		throw error;
	}
	try {
		return JSON.parse(text);
	} catch {
		return undefined;
	}
}

/** Whether a record or charge file is too old to charge anything; by its own time while it cannot be read. */
function tooOldToCharge(file: string): boolean {
	let createdAt: unknown;
	try {
		const record = readJsonIfPresent(file);
		if (record === undefined) return true;
		createdAt = record.created_at;
	} catch {
		// the record is written when extraction ends, and a rename keeps that time
		createdAt = statSync(file).mtimeMs;
	}
	return !(Number(createdAt) >= oldestChargeThatMatters());
}

function chargePath(stagingDir: string): string {
	return join(dirname(dirname(stagingDir)), basename(stagingDir) + CHARGE_SUFFIX);
}

function removeExpiredCharges(location: string): void {
	for (const name of listDir(location)) {
		if (!name.endsWith(CHARGE_SUFFIX)) continue;
		try {
			if (tooOldToCharge(join(location, name))) rmSync(join(location, name), { force: true });
		} catch (error) {
			logger.warn(`Could not remove the quota charge ${join(location, name)} or tell its age`, error);
		}
	}
}

function hasInstalledPart(record: StagedRecord): boolean {
	return record.parts.some((part) => installedIdentity(part, true) !== undefined);
}

/**
 * The area's record, to judge its charge by: undefined when it has none that charges anything. Where
 * the record is gone and its charge is there, the move was made, perhaps by an attempt whose flush of
 * the parent directories failed, so they are flushed again. Throws when the record cannot be read.
 */
function recordToCharge(stagingDir: string): StagedRecord | undefined {
	const file = join(stagingDir, STAGED_RECORD);
	const record = readJsonIfPresent(file);
	if (isStagedRecord(record, stagingDir)) return record;
	if (!pathPresent(file) && pathPresent(stagingDir) && pathPresent(chargePath(stagingDir)))
		syncRenameParents(file, chargePath(stagingDir));
	return undefined;
}

/**
 * Before a receipt's staged archive is removed. Where any part was installed, the payload is now live
 * data that no `staged.json` in an area counts, so unless a fresh quota report measured after the archive,
 * the record itself is moved beside the areas as its charge: a rename, which needs no space, to where
 * `stagedSinceReport` reads charges. A report that is stale or cannot be read keeps it too: the next one
 * published may have measured before the archive. Rejects when the record cannot be read or moved, and the caller then leaves
 * the area, whose record still charges.
 */
export async function keepInstalledCharge(stagingDir: string): Promise<void> {
	removeExpiredCharges(dirname(dirname(stagingDir)));
	const record = recordToCharge(stagingDir);
	if (!record || !hasInstalledPart(record)) return;
	const reportPath = quotaStatusPath();
	if (!reportPath || !pathPresent(reportPath)) return;
	const measuredAt = quotaMeasuredAt(await getQuotaStatus());
	if (measuredAt !== undefined && measuredAfter(record, measuredAt)) return;
	renameDurably(join(stagingDir, STAGED_RECORD), chargePath(stagingDir));
}

/**
 * Whether the startup sweep may remove an area. One whose charge `keepInstalledCharge` could not keep
 * was left with the record that still charges the quota, so the move is tried again here, without the
 * report (a charge no report predates is ignored and then expires). While the record cannot be read
 * or moved the area stays, until the record is too old to charge anything.
 */
function sweepMayRemove(area: string): boolean {
	try {
		const record = recordToCharge(area);
		if (!record || !(record.created_at >= oldestChargeThatMatters())) return true;
		if (hasInstalledPart(record)) renameDurably(join(area, STAGED_RECORD), chargePath(area));
		return true;
	} catch (error) {
		const file = join(area, STAGED_RECORD);
		try {
			// with the record gone the move was made and its flush failed: the area stays so a later sweep flushes it
			if (pathPresent(file) && tooOldToCharge(file)) return true;
		} catch {
			// its age is unknown too, so it stays
		}
		logger.warn(
			`Could not keep the quota charge of the archive installed from ${area}; the area stays until a later startup`,
			error
		);
		return false;
	}
}

/**
 * The budget every part under the storage quota's root is charged to as well, whichever filesystem it is on.
 * With no fresh report it is unbounded and only counts, since a report published later can predate the bytes.
 */
export const QUOTA_BUDGET = 'quota';

/** What staging may write: the bytes each budget has left, and the budgets each part is charged to. */
interface StagingBudgets {
	remaining: Map<string, number>;
	keys: Map<StagedPart, readonly string[]>;
}

function lessReserve(available: number, size: number): number {
	return Math.max(0, available - Math.max(MIN_RESERVE_BYTES, Math.floor(size * RESERVE_RATIO)));
}

/**
 * One sample per filesystem, and one of the quota, when staging starts: what is free, less a reserve for
 * the databases it serves. Serialized extraction makes a statfs sample current; the quota sample is charged
 * with what was written since the same report measured.
 */
export async function stagingBudgets(plan: StagingPlan): Promise<StagingBudgets> {
	const report = await getQuotaStatus();
	const measuredAt = quotaMeasuredAt(report);
	// a fresh report with no usable measurement time still bounds the restore, with everything charged
	const status = isFreshQuotaStatus(report) ? report : null;
	const remaining = new Map<string, number>();
	const keys = new Map<StagedPart, readonly string[]>();
	for (const part of plan.parts) {
		const device = String(statSync(part.staged).dev);
		if (!remaining.has(device)) {
			const fs = await statfs(part.staged);
			remaining.set(device, lessReserve(fs.bavail * fs.bsize, fs.blocks * fs.bsize));
		}
		// per part, not per device: a part inside the quota's root can share a device with one outside it
		const { available, size, basis } = await getStorageSpaceStats(part.staged, status);
		if (basis === 'quota') {
			if (!(remaining.get(QUOTA_BUDGET)! < Infinity)) {
				const charged = await stagedSinceReport(measuredAt, plan);
				remaining.set(QUOTA_BUDGET, lessReserve(available - charged, size));
			}
		} else if (await isWithinQuotaRoot(part.staged)) {
			if (!remaining.has(QUOTA_BUDGET)) remaining.set(QUOTA_BUDGET, Infinity);
		} else {
			keys.set(part, [device]);
			continue;
		}
		keys.set(part, [device, QUOTA_BUDGET]);
	}
	return { remaining, keys };
}

export function assertUploadFits(plan: StagingPlan, budgets: StagingBudgets, contentLength: number | undefined): void {
	if (!Number.isFinite(contentLength)) return;
	let total = 0;
	for (const [key, bytes] of budgets.remaining) if (key !== QUOTA_BUDGET) total += bytes;
	if (plan.parts.every((part) => budgets.keys.get(part)?.includes(QUOTA_BUDGET))) {
		total = Math.min(total, budgets.remaining.get(QUOTA_BUDGET)!);
	}
	if (contentLength! > total) {
		throw new ClientError(
			`The archive is ${contentLength} bytes as sent, more than the ${total} this restore may use beside database directory ${plan.parts[0].destination} and its blob roots. That length includes the tar and upload framing, so an uncompressed archive of many small files can be refused although its files fit; send it gzip-compressed, as get_backup makes it by default`,
			HTTP_STATUS_CODES.INSUFFICIENT_STORAGE
		);
	}
}

/** Routes each archive entry to its part. A manifest-less archive is treated as carrying the blob trees it has. */
export function archiveRouter(
	plan: StagingPlan,
	options: {
		acceptIncompatible: boolean;
		/**
		 * Admit an archive made with `exclude_blobs`, whose records keep the blob files already here. One with
		 * no manifest, which cannot say how it was made, is then taken as one.
		 */
		allowEngineOnly: boolean;
		onManifest: (manifest: BackupArchiveManifest | null, waived: string[]) => void;
		/** The budgets each part is charged to; each part's filesystem by default. */
		budgetKeys?: Map<StagedPart, readonly string[]>;
	}
): ArchiveRouter & { readonly engineOnly: boolean } {
	const engine = plan.parts[0];
	const blobParts = plan.parts.filter((part) => part.kind === 'blobs');
	const budgetsOf = (part: StagedPart) => options.budgetKeys?.get(part) ?? [String(statSync(part.staged).dev)];
	const engineBudgets = budgetsOf(engine);
	const blobBudgets = blobParts.map(budgetsOf);
	let engineOnly = false;
	let excludedBy = "the archive's manifest says it was made with exclude_blobs";
	return {
		get engineOnly() {
			return engineOnly;
		},
		admitManifest(manifest) {
			let waived: string[] = [];
			if (manifest) {
				waived = assertArchiveRestorable(manifest, { acceptIncompatible: options.acceptIncompatible });
				if (
					typeof manifest.blobs !== 'boolean' ||
					!Number.isSafeInteger(manifest.blob_root_count) ||
					manifest.blob_root_count < 0
				) {
					throw new ClientError(
						`Archive manifest ${ARCHIVE_MANIFEST_ENTRY} has no valid 'blobs' and 'blob_root_count'`
					);
				}
				engineOnly = !manifest.blobs;
				if (engineOnly && !options.allowEngineOnly) {
					throw new ClientError(
						"The archive was made with exclude_blobs=true and carries no blob files. To restore its records over the blob files already in this database's blob paths, pass allow_engine_only=true; a record whose blob file is missing fails the restore unless accept_unverified_blobs=true is passed too"
					);
				}
				if (manifest.blob_root_count > blobParts.length) {
					throw new ClientError(
						`The archive ${engineOnly ? 'was made from a database with' : 'has'} ${manifest.blob_root_count} blob root(s), but this instance has ${blobParts.length} blob path(s); configure matching storage.blobPaths before restoring`
					);
				}
			} else if (options.allowEngineOnly) {
				// an archive from before manifests (v5.3.2) cannot say it was made with exclude_blobs; the request says so
				engineOnly = true;
				excludedBy = 'allow_engine_only restores an archive with no manifest without its blobs';
			}
			if (!engineOnly) for (const part of blobParts) unlinkedEntry(part.destination);
			options.onManifest(manifest, waived);
		},
		route(segments, kind): EntryDestination | null {
			if (segments.length === 1 && segments[0] === 'README.md' && kind === 'file') return null;
			if (segments[0] !== BLOB_PART) return { root: engine.staged, segments, budgets: engineBudgets };
			if (engineOnly) {
				throw new ClientError(`Archive entry ${JSON.stringify(segments.join('/'))} is a blob file, but ${excludedBy}`);
			}
			if (segments.length === 1) {
				if (kind === 'directory') return null;
				throw new ClientError(`Archive entry "blobs" must be a directory`);
			}
			if (segments.length === 2 && segments[1] === 'README.md' && kind === 'file') return null;
			if (!CANONICAL_INDEX.test(segments[1])) {
				throw new ClientError(
					`Archive entry ${JSON.stringify(segments.join('/'))} is not under a blobs/<root index> directory`
				);
			}
			const index = Number(segments[1]);
			const part = blobParts[index];
			if (!part) {
				throw new ClientError(
					`The archive has blob root ${index}, but this instance has ${blobParts.length} blob path(s); configure matching storage.blobPaths before restoring`
				);
			}
			if (segments.length === 2 && kind === 'file')
				throw new ClientError(`Archive entry "blobs/${index}" must be a directory`);
			return { root: part.staged, segments: segments.slice(2), budgets: blobBudgets[index] };
		},
	};
}

function identity(path: string): { ino: string } {
	return { ino: String(statSync(path, { bigint: true }).ino) };
}

export function withIdentities(parts: StagedPart[]): StagedPart[] {
	return parts.map((part) => ({ ...part, ...identity(part.staged) }));
}

export function writeStagedRecord(stagingDir: string, record: StagedRecord): void {
	writeFileDurably(join(stagingDir, STAGED_RECORD), JSON.stringify(record), STAGED_RECORD_TEMP);
}

function isStagedRecord(record: any, stagingDir: string): record is StagedRecord {
	return (
		record != null &&
		record.version === STAGED_RECORD_VERSION &&
		(record.state === 'extracted' || record.state === 'proven') &&
		Array.isArray(record.parts) &&
		record.parts[0]?.kind === 'engine' &&
		record.staging_id === basename(stagingDir)
	);
}

export function readStagedRecord(stagingDir: string, databaseName?: string): StagedRecord {
	let record: any;
	try {
		record = JSON.parse(readFileSync(join(stagingDir, STAGED_RECORD), 'utf8'));
	} catch (error: any) {
		throw new ClientError(
			`The staged archive is no longer available (${error?.code ?? 'unreadable'}); upload it again`,
			410
		);
	}
	if (!isStagedRecord(record, stagingDir)) {
		throw new ClientError('The staged archive record is not valid; upload the archive again', 410);
	}
	if (databaseName !== undefined && record.database !== databaseName) {
		throw new ClientError(`The staged archive was uploaded for database '${record.database}', not '${databaseName}'`);
	}
	return record as StagedRecord;
}

export function stagingDirFor(databaseDir: string, stagingId: string): string {
	if (typeof stagingId !== 'string' || !STAGING_ID_PATTERN.test(stagingId)) {
		throw new ClientError(`'staging_id' does not name a staged archive`);
	}
	return join(restoreMetaDir(databaseDir), restoreMetaKey(databaseDir) + STAGED_SUFFIX, stagingId);
}

type PartAction = 'move-aside-and-install' | 'install' | 'installed';

function statIfPresent(path: string, followLink = true) {
	try {
		return followLink ? statSync(path, { bigint: true }) : lstatSync(path, { bigint: true });
	} catch (error: any) {
		if (error?.code === 'ENOENT') return undefined;
		throw error;
	}
}

/** The entry at a destination as a rename meets it: one that replaces a link rather than following it. */
function unlinkedEntry(path: string) {
	const entry = statIfPresent(path, false);
	if (entry?.isSymbolicLink()) {
		throw linkRefusal(
			path,
			'a restore installs each directory by renaming it into place, which would replace the link rather than what it points to. Replace the link with the directory itself, or remove a link whose target is gone, then retry'
		);
	}
	return entry;
}

function linkRefusal(path: string, reason: string): ClientError {
	let described = '';
	try {
		described = ` to ${JSON.stringify(readlinkSync(path))}`;
		if (!pathPresent(path)) described += ', which does not exist';
	} catch {
		// only the description is lost (a link removed since, a loop); the lstat decided the refusal
	}
	return new ClientError(`Cannot restore the archive while ${path} is a symbolic link${described}: ${reason}`, 409);
}

/** The recorded directory itself, never a link to it, which a rename would install as a link. */
function isRecordedDirectory(path: string, part: StagedPart): boolean {
	const found = statIfPresent(path, false);
	return !!found?.isDirectory() && String(found.ino) === part.ino;
}

/**
 * An inode number names a directory only within its filesystem, so an installed part is also checked to
 * be on the filesystem of its staging area, which outlives the rename. Both are read now: a device number
 * a reboot or remount renumbered changes on both sides. `throughLink` accepts a link to the directory,
 * which only the quota's count may: the installed bytes are on disk either way.
 */
function installedIdentity(part: StagedPart, throughLink = false): string | undefined {
	const destination = statIfPresent(part.destination, throughLink);
	if (!destination?.isDirectory() || String(destination.ino) !== part.ino) return undefined;
	const area = statIfPresent(dirname(part.staged));
	return area?.dev === destination.dev ? String(destination.ino) : undefined;
}

function installedHere(part: StagedPart): boolean {
	return installedIdentity(part) !== undefined;
}

export interface InstalledPart {
	kind: StagedPart['kind'];
	index?: number;
	ino: string;
}

/**
 * After the swap, over the record and not the swap's own loop: every part the staged proof recorded is
 * the directory now at its destination, so a part the swap left on the previous generation fails the
 * restore before its receipt commits. Metadata only, so the outage does not grow with the database.
 */
export function assertStagedSwapInstalled(record: StagedRecord): InstalledPart[] {
	return record.parts.map((part) => {
		const name = part.kind === 'engine' ? 'the database directory' : `blob root ${part.index}`;
		if (isRecordedDirectory(part.staged, part)) {
			throw new Error(
				`The swap did not install ${name} (${part.destination}): the proven directory is still staged at ${part.staged}`
			);
		}
		if (statIfPresent(part.staged, false)) {
			throw new Error(
				`After the swap, an unexpected entry is at ${part.staged}, where ${name} (${part.destination}) was staged`
			);
		}
		const ino = installedIdentity(part);
		if (ino === undefined) {
			throw new Error(
				`After the swap, ${name} (${part.destination}) is not the directory the staged proof recorded (inode ${part.ino})`
			);
		}
		return { kind: part.kind, ...(part.index === undefined ? {} : { index: part.index }), ino };
	});
}

/** Decided from the disk alone, so a retry after any crash runs the same table. */
function partAction(part: StagedPart): PartAction {
	const staged = statIfPresent(part.staged, false) !== undefined;
	const destination = unlinkedEntry(part.destination) !== undefined;
	const previous = statIfPresent(part.previous, false);
	if (!staged) {
		if (destination && installedHere(part)) return 'installed';
		throw new Error(
			`Restore staging for ${part.destination} is gone and the destination is not the staged directory; the swap cannot continue`
		);
	}
	if (!isRecordedDirectory(part.staged, part)) {
		throw new Error(`The staged directory ${part.staged} is not the one the staged proof recorded`);
	}
	if (!destination) return 'install';
	if (previous) {
		// a link left by an earlier swap's move aside, with the destination gone, still resumes
		if (previous.isSymbolicLink()) {
			throw linkRefusal(
				part.previous,
				`it occupies the path ${part.destination} is moved aside to. Move that link out of the staging area without changing what it points to, then retry`
			);
		}
		throw new Error(
			`${part.destination} exists although its replaced generation was already moved to ${part.previous}; the swap stops rather than replace it`
		);
	}
	return 'move-aside-and-install';
}

/**
 * What a part's renames need, for every part before any is renamed, since one installed and the next refused
 * leaves the database blocked after a partial swap. Staging checked the filesystem when it began, and a mount
 * point or a permission can change before the swap, as while a restart restore waits for its startup.
 */
function assertRenamable(part: StagedPart, action: PartAction): void {
	if (action === 'installed') return;
	const moving = action === 'move-aside-and-install';
	const device = statSync(part.staged).dev;
	for (const path of [dirname(part.destination), ...(moving ? [part.destination, dirname(part.previous)] : [])]) {
		if (statSync(path).dev !== device) {
			throw new ClientError(
				`Cannot install the archive at ${part.destination}: ${path} is no longer on the filesystem of ${part.staged} (is a filesystem mounted there?), and a restore installs by rename; the swap stopped before renaming anything`,
				409
			);
		}
	}
	for (const path of new Set([
		dirname(part.staged),
		dirname(part.destination),
		...(moving ? [dirname(part.previous)] : []),
	])) {
		try {
			accessSync(path, fsConstants.W_OK | fsConstants.X_OK);
		} catch (error: any) {
			throw new ClientError(
				`Cannot install the archive at ${part.destination}: ${path} cannot be written (${error?.code ?? error?.message}), and a restore installs by rename; the swap stopped before renaming anything`,
				409
			);
		}
	}
}

/**
 * An engine-only archive was admitted against the blob paths of its upload; a restart restore is
 * applied under those of a later start, so it is held to its recorded count again.
 */
export function assertStagedRootCount(record: StagedRecord, blobRoots: string[]): void {
	if (isEngineOnly(record) && record.manifest && record.manifest.blob_root_count > blobRoots.length) {
		throw new ClientError(
			`The archive was made from a database with ${record.manifest.blob_root_count} blob root(s), but this instance now has ${blobRoots.length} blob path(s) (storage.blobPaths changed); configure matching storage.blobPaths, then resume the restore if it is still pending, or restore the archive again`,
			409
		);
	}
}

/** Checked before the checks that follow links, so a linked destination is refused as one. */
export function assertStagedPartsUnlinked(record: StagedRecord): void {
	for (const part of record.parts) unlinkedEntry(part.destination);
}

/**
 * A restart restore checks this before its rollback copy too: the copy is taken from the destinations
 * configuration names, so it covers what the swap replaces only while they are the recorded ones.
 */
export function assertStagedDestinations(record: StagedRecord, databaseDir: string, blobRoots: string[]): void {
	const blobParts = record.parts.filter((part) => part.kind === 'blobs');
	const expected = [databaseDir, ...(isEngineOnly(record) ? [] : blobRoots)].map((path) => resolve(path));
	const recorded = [record.parts[0].destination, ...blobParts.map((part) => part.destination)].map((path) =>
		resolve(path)
	);
	if (
		record.parts[0].kind !== 'engine' ||
		expected.length !== recorded.length ||
		expected.some((path, index) => path !== recorded[index])
	) {
		throw new ClientError(
			`The archive was staged for ${recorded.join(', ')}, but this instance now places database '${record.database}' at ${expected.join(', ')} (storage.path or storage.blobPaths changed); put the setting back, then resume the restore if it is still pending, or restore the archive again`,
			409
		);
	}
}

/**
 * Before anything is destroyed: the record is proven, every destination is where current configuration
 * puts it and is not LMDB, and every part is either already installed or still staged and renamable.
 */
export function verifyStagedSwap(record: StagedRecord, databaseDir: string, blobRoots: string[]): void {
	if (record.state !== 'proven') throw new Error('The staged archive has not been proven');
	assertStagedDestinations(record, databaseDir, blobRoots);
	assertStagedRootCount(record, blobRoots);
	assertStagedPartsUnlinked(record);
	assertDestinationsApart([databaseDir, ...blobRoots]);
	assertRocksDestination(record.database, databaseDir);
	for (const part of record.parts) assertRenamable(part, partAction(part));
}

function syncRenameParents(from: string, to: string): void {
	fsyncDirectory(dirname(to));
	if (dirname(from) !== dirname(to)) fsyncDirectory(dirname(from));
}

function renameDurably(from: string, to: string): void {
	renameSync(from, to);
	syncRenameParents(from, to);
}

export function applyStagedSwap(record: StagedRecord): void {
	for (const part of record.parts) {
		const action = partAction(part);
		// a rename found already done may be one whose parent directories were never flushed
		if (action === 'move-aside-and-install') renameDurably(part.destination, part.previous);
		else if (statIfPresent(part.previous, false)) syncRenameParents(part.destination, part.previous);
		if (action === 'installed') syncRenameParents(part.staged, part.destination);
		else renameDurably(part.staged, part.destination);
	}
}

function configuredBlobPaths(): string[] {
	const blobPaths: string | string[] | undefined = envGet(CONFIG_PARAMS.STORAGE_BLOBPATHS);
	if (typeof blobPaths === 'string' && blobPaths) return [blobPaths];
	return blobPaths?.length ? (blobPaths as string[]) : [join(getHdbBasePath(), 'blobs')];
}

/** Unread, it may hold space the report has not counted, and admitting against a guess could pass the quota. */
function unreadForQuota(path: string, error: any): ServerError {
	return new ServerError(
		`Cannot read ${path}, which records space archive restores have taken since the last quota report (${error?.code ?? error?.message}); retry the upload shortly`,
		HTTP_STATUS_CODES.SERVICE_UNAVAILABLE
	);
}

/** For the quota's count: a directory that is not there holds nothing, and one that cannot be listed refuses the admission. */
async function listDirAsync(directory: string): Promise<string[]> {
	try {
		return await readdir(directory);
	} catch (error: any) {
		if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') return [];
		throw unreadForQuota(directory, error);
	}
}

function listDir(directory: string): string[] {
	try {
		return readdirSync(directory);
	} catch (error: any) {
		if (error?.code !== 'ENOENT') logger.warn(`Could not list ${directory} for restore staging`, error);
		return [];
	}
}

/**
 * After startup recovery: every area an earlier process created that no receipt names, as its own or as
 * one it took over. A key whose receipt cannot be read, or that has a marker and no readable receipt,
 * keeps every area, since recovery leaves that database blocked rather than guess what it needs. So
 * does an area whose record still charges the quota and cannot be moved (`sweepMayRemove`).
 * Returns what was removed.
 */
export function sweepStagingAtStartup(roots: string[] = databaseRoots(), blobPaths = configuredBlobPaths()): string[] {
	// decided per root and then joined, so no root's receipt can clear another root's hold on a key
	const held = new Set<string>();
	const owned = new Set<string>();
	for (const root of roots) {
		const metaDir = join(root, RESTORE_META_DIR);
		const receipts = new Map<string, RestoreReceiptRead>();
		const markers: string[] = [];
		for (const name of listDir(metaDir)) {
			if (name.endsWith(RESTORE_RECEIPT_SUFFIX)) {
				const read = readRestoreReceiptFile(join(metaDir, name));
				receipts.set(name.slice(0, -RESTORE_RECEIPT_SUFFIX.length), read);
				if (read.kind !== 'valid') continue;
				for (const dir of [read.receipt.staging_dir, ...(read.receipt.superseded_staging_dirs ?? [])])
					if (dir) owned.add(basename(dir));
			} else if (name.endsWith(RESTORING_MARKER_SUFFIX)) {
				markers.push(name.slice(0, -RESTORING_MARKER_SUFFIX.length));
			}
		}
		for (const [key, read] of receipts) if (read.kind === 'unreadable') held.add(key);
		for (const key of markers) if (receipts.get(key)?.kind !== 'valid') held.add(key);
	}
	const removed: string[] = [];
	const locations = new Set([...roots, ...blobPaths].map((path) => join(resolve(path), RESTORE_META_DIR)));
	for (const location of locations) {
		removeExpiredCharges(location);
		for (const name of listDir(location)) {
			if (!name.endsWith(STAGED_SUFFIX)) continue;
			if (held.has(name.slice(0, -STAGED_SUFFIX.length))) continue;
			for (const id of listDir(join(location, name))) {
				const owner = parseStagingId(id);
				if ((owner && owner.incarnation === processIncarnation) || owned.has(id)) continue;
				const area = join(location, name, id);
				try {
					if (!lstatSync(area).isDirectory() || !sweepMayRemove(area)) continue;
					rmSync(area, { recursive: true, force: true });
					removed.push(area);
				} catch (error) {
					logger.warn(`Could not remove the restore staging area ${area}`, error);
				}
			}
			removeEmptyStagedDir(join(location, name));
		}
	}
	return removed;
}
