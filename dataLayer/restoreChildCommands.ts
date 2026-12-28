import { closeSync, existsSync, fsyncSync, openSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { chmod, readdir, stat } from 'node:fs/promises';
import { RocksDatabase, backups, getRegistryStatus, validateTransactionLogStore } from '@harperfast/rocksdb-js';
import { initSync, setProperty } from '../utility/environment/environmentManager.ts';
import { CONFIG_PARAMS } from '../utility/hdbTerms.ts';
import { ClientError, ServerError } from '../utility/errors/hdbError.ts';
import { isUnsupportedSyncError } from '../utility/fsync.ts';
import {
	type DatabaseGeneration,
	getDatabaseGeneration,
	joinedOriginIdCheck,
	SnapshotJoinRefused,
	stampDatabaseDirectory,
	stampSnapshotJoin,
	type SnapshotJoin,
	type SnapshotJoinIdentity,
} from '../resources/auditStore.ts';
import {
	openRestoredGeneration,
	closeRestoredGeneration,
	openRocksDatabase,
	type RestoredGeneration,
} from '../resources/databases.ts';
import { replayLogs, type ReplaySummary } from '../resources/replayLogs.ts';
import {
	assessBlobReferences,
	BULK_SCAN_READAHEAD_BYTES,
	databasePaths,
	getBlobPathsForDatabaseName,
	highestAuditedBlobFileId,
	raiseBlobFileIdFloor,
	type BlobReferenceAssessment,
} from '../resources/blob.ts';
import {
	assertBlobSnapshotRestorable,
	assertRestoreDestinationsUsable,
	fsyncTree,
	restoreBlobSnapshot,
} from './blobBackup.ts';
import type { InstalledPart, StagedRecord } from './archiveStaging.ts';
import type { BackupManifest } from './backupManifest.ts';
import { readRestoreReceipt } from './restoreReceipt.ts';
import { RESTORE_META_DIR } from './restoreMarker.ts';
import logger from '../utility/logging/harper_logger.ts';
import type { ReceiptAuthorization, RestoreChildCommand, RestoreChildSpec } from './restoreChildRunner.ts';
import {
	assertBackupReadable,
	BackupInProgressError,
	createPreRestoreBackup,
	isRocksDbLockError,
	verifyBackupFiles,
} from './rocksdbBackup.ts';

export function initializeRestoreChildEnvironment(spec: RestoreChildSpec): void {
	initSync();
	for (const [name, value] of Object.entries(spec.configOverrides ?? {})) setProperty(name, value);
	setProperty(CONFIG_PARAMS.STORAGE_ROCKS_BLOCKCACHESIZE, spec.blockCacheSize);
	setProperty(CONFIG_PARAMS.STORAGE_ROCKS_WRITEBUFFERMANAGERSIZE, spec.writeBufferManagerSize);
}

/** True only while the receipt on disk still names the attempt this child was started for. */
export function assertReceiptAuthorizes(authorization: ReceiptAuthorization): boolean {
	const read = readRestoreReceipt(authorization.databasePath);
	return (
		read.kind === 'valid' &&
		read.receipt.operation_id === authorization.operationId &&
		read.receipt.attempts === authorization.attempt &&
		read.receipt.state === (authorization.state ?? 'applying')
	);
}

interface ApplyAndProveArgs {
	operationId?: string;
	databaseName: string;
	sourceDatabase: string;
	databasePath: string;
	backupDir: string;
	backupId?: number;
	manifest?: BackupManifest;
	/** `staged_tree`: install the proven staged archive in `stagingDir` instead of restoring a backup. */
	sourceKind?: 'staged_tree';
	stagingDir?: string;
	blobRoots: string[];
	probe: boolean;
	interrupted: boolean;
	acceptUnverifiedBlobs?: boolean;
	/** The join the staged copy was stamped with: its rows and history are checked for ids the join cannot own. */
	joined?: SnapshotJoin;
}

export interface RestoreEvidence {
	tables: string[];
	required_stores: Record<string, string[]>;
	replay: ReplaySummary;
	blobs: Omit<BlobReferenceAssessment, 'blobIntegrity'> & { blob_integrity: string; waived?: boolean };
	durability: 'full' | 'no-directory-fsync';
	/** A staged proof's stores read to their end, beyond the primary stores the blob assessment reads. */
	stores_read?: string[];
	installed_parts?: InstalledPart[];
}

async function probeEngineLock(databaseName: string, databasePath: string): Promise<void> {
	if (!existsSync(join(databasePath, 'CURRENT'))) return;
	let handle: RocksDatabase | undefined;
	try {
		handle = RocksDatabase.open(databasePath);
	} catch (error: any) {
		if (isRocksDbLockError(error)) {
			throw new BackupInProgressError(
				`Cannot restore database '${databaseName}': it is open by a running Harper process — stop Harper before restoring offline`
			);
		}
		// corrupt or half-restored: exactly what the restore recovers
	}
	handle?.close();
}

/** Where an apply-and-prove failed: only `verify` and `probe` leave the target untouched. */
type RestorePhase = 'verify' | 'probe' | 'apply' | 'prove';

const STEP_REPORT_EVERY_ROWS = 1_000_000;
let currentStep: { name: string; startedAt: number } | undefined;

/** Tells the parent which step this child is on, and logs how long the step before it took. */
function reportStep(name: string | undefined, done?: number): void {
	const now = performance.now();
	if (currentStep?.name !== name) {
		if (currentStep)
			logger.notify?.(`Restore step '${currentStep.name}' took ${Math.round(now - currentStep.startedAt)}ms`);
		currentStep = name === undefined ? undefined : { name, startedAt: now };
	}
	if (name !== undefined) process.send?.({ type: 'step', step: name, ...(done !== undefined && { done }) });
}

function rowCounter(step: string): () => void {
	let rows = 0;
	return () => {
		if (++rows % STEP_REPORT_EVERY_ROWS === 0) reportStep(step, rows);
	};
}

async function inPhase<T>(phase: RestorePhase, run: () => Promise<T>): Promise<T> {
	try {
		return await run();
	} catch (error: any) {
		if (error && typeof error === 'object' && error.phase === undefined) error.phase = phase;
		throw error;
	}
}

const DESTRUCTION_PERMIT_TIMEOUT_MS = 30_000;

/** Tells the parent the purge is next and waits for it to mark the target; outside a child, a no-op. */
function announceDestruction(): Promise<void> {
	if (!process.send) return Promise.resolve();
	return new Promise((resolve, reject) => {
		const onMessage = (message: any) => {
			if (message?.type !== 'proceed') return;
			clearTimeout(timer);
			process.off('message', onMessage);
			resolve();
		};
		const timer = setTimeout(() => {
			process.off('message', onMessage);
			reject(new Error('The restoring process never permitted the purge'));
		}, DESTRUCTION_PERMIT_TIMEOUT_MS);
		process.on('message', onMessage);
		process.send!({ type: 'destroying' });
	});
}

async function applyAndProve(args: ApplyAndProveArgs): Promise<RestoreEvidence> {
	if (args.sourceKind === 'staged_tree') return applyStagedAndProve(args);
	await inPhase('verify', async () => {
		// this process read the config file itself, which an edit since the server started can leave with
		// fewer blob paths than admission counted
		await assertBlobSnapshotRestorable(
			args.backupDir,
			args.backupId!,
			getBlobPathsForDatabaseName(args.databaseName),
			args.manifest
		);
		await assertBackupReadable(
			args.backupDir,
			args.backupId,
			args.manifest,
			args.sourceDatabase,
			args.databaseName,
			() => args.interrupted
		);
		// the paths apply writes, which the parent chose, not this process's configuration
		await assertRestoreDestinationsUsable(
			args.databaseName,
			args.databasePath,
			args.manifest!.blobs ? args.blobRoots : []
		);
	});
	if (args.probe) await inPhase('probe', () => probeEngineLock(args.databaseName, args.databasePath));
	await inPhase('apply', async () => {
		await announceDestruction();
		// an engine-only backup leaves the live blob roots as they are, so it has no reason to touch them
		const roots = args.manifest!.blobs ? [args.databasePath, ...args.blobRoots] : [args.databasePath];
		// a copy keeps its source's mode, so a read-only repository (`immutable_source`) yields read-only
		// transaction logs and blobs: before the purge, so debris an earlier attempt left can be removed,
		// and after the copy, so the new generation is one this database can write
		for (const root of roots) await makeOwnerWritable(root);
		await backups.restore(args.backupDir, args.databasePath, { backupId: args.backupId, mode: 'purgeAllFiles' });
		if (args.manifest!.blobs) {
			await restoreBlobSnapshot(args.backupDir, args.backupId!, args.sourceDatabase, args.blobRoots, {
				durable: true,
				targetDatabase: args.databaseName,
			});
		}
		for (const root of roots) await makeOwnerWritable(root);
		await stampDatabaseDirectory(args.databasePath, { carriesLog: true });
	});
	return inPhase('prove', () => prove(args, { engineOnly: !args.manifest!.blobs }));
}

async function makeOwnerWritable(root: string): Promise<void> {
	let entries;
	try {
		await addMode(root, 0o700);
		entries = await readdir(root, { withFileTypes: true });
	} catch (error: any) {
		if (error.code === 'ENOENT') return;
		throw error;
	}
	for (const entry of entries) {
		const path = join(root, entry.name);
		if (entry.isDirectory()) await makeOwnerWritable(path);
		else if (entry.isFile()) await addMode(path, 0o600);
	}
}

async function addMode(path: string, bits: number): Promise<void> {
	const { mode } = await stat(path);
	if ((mode & bits) !== bits) await chmod(path, mode | bits);
}

/** Whether this filesystem flushes a directory's entries, which the durable writes above tolerated silently. */
function directoryFsyncSupported(directory: string): boolean {
	let fd: number;
	try {
		fd = openSync(directory, 'r');
	} catch (error) {
		if (isUnsupportedSyncError(error)) return false;
		throw error;
	}
	try {
		fsyncSync(fd);
		return true;
	} catch (error) {
		if (isUnsupportedSyncError(error)) return false;
		throw error;
	} finally {
		closeSync(fd);
	}
}

/** What a failed proof calls the database: a staged archive is proven before it replaces anything. */
function provenDatabase(databaseName: string, staged = false): string {
	return `The ${staged ? 'extracted' : 'restored'} ${databaseName} database`;
}

function assertTablesLoaded(generation: RestoredGeneration, database: string, source: 'archive' | 'backup'): void {
	const missingTables = [...generation.requiredStores.keys()].filter((table) => !generation.tables[table]);
	if (missingTables.length > 0) {
		throw new Error(`${database} did not load table(s) the ${source} contains: ${missingTables.join(', ')}`);
	}
}

interface ProveOptions {
	/** Resolve blob references here instead of the configured roots: a staged proof never writes the live ones. */
	blobRoots?: string[];
	/** Read every store to its end, not only the primary stores the blob assessment reads. */
	scanEveryStore?: boolean;
	/** Where the generation came from, for the messages; a staged proof's is the archive. */
	source?: 'archive' | 'backup';
	/** The source carries no blob files, so its references resolve against the blob paths already here. */
	engineOnly?: boolean;
	/**
	 * Blob roots whose files the references are checked against, read only, while `blobRoots` (the
	 * roots the generation is opened with) are placeholders that do not exist, so nothing the child runs
	 * can write or remove a file here.
	 */
	checkBlobsIn?: string[];
	/** A second proof of a generation an earlier one already raised the blob file-ID floor of. */
	recheck?: boolean;
	/** An archive with no manifest, which cannot say whether it was made with `exclude_blobs`. */
	noManifest?: boolean;
	/** A resume after the engine part was installed, which takes no `accept_unverified_blobs`. */
	resumed?: boolean;
}

async function prove(args: ApplyAndProveArgs, options: ProveOptions = {}): Promise<RestoreEvidence> {
	const generation = openRestoredGeneration(args.databasePath, args.databaseName);
	databasePaths.set(generation.rootStore as any, options.blobRoots ?? args.blobRoots);
	const staged = options.blobRoots !== undefined;
	const source = options.source ?? (staged ? 'archive' : 'backup');
	let evidence: RestoreEvidence;
	try {
		assertTablesLoaded(generation, provenDatabase(args.databaseName, staged), source);
		reportStep('replaying the transaction logs');
		const replay = (await replayLogs(generation.rootStore, generation.tables, { policy: 'restore' })) as ReplaySummary;
		// the scan is also the strict read of every record, so the waiver relaxes only the blob verdict
		// an archive's file IDs are its own choice, so a reference outside its roots is refused, never waived
		let outsideRoots = 0;
		const checkIn = options.checkBlobsIn ?? options.blobRoots;
		// after the replay, so an id only the log carried is checked as the row it became
		const refusedOrigin = args.joined && joinedOriginIdCheck(generation.rootStore, args.joined);
		let joinRefusal: string | undefined;
		const checkOrigin = refusedOrigin && ((id: number | undefined) => void (joinRefusal ??= refusedOrigin(id)));
		const checkRefs = (refs?: Array<{ nodeId: number }>) => {
			if (refs) for (const ref of refs) checkOrigin!(ref.nodeId);
		};
		reportStep('checking every row');
		const countRow = rowCounter('checking every row');
		const { blobIntegrity, ...assessment } = await assessBlobReferences(generation.tables, {
			inspect:
				checkOrigin &&
				((entry) => {
					countRow();
					checkOrigin(entry.nodeId);
					checkRefs(entry.additionalAuditRefs);
					checkRefs(entry.receivedIdentityRefs);
					if (entry.copiedDeleteBoundary) checkOrigin(entry.copiedDeleteBoundary.nodeId);
				}),
			resolvePath:
				staged &&
				((path) => {
					const moved = inRootsOf(path, options.blobRoots!, checkIn!);
					if (moved !== undefined) return moved;
					outsideRoots++;
					return path;
				}),
		});
		if (outsideRoots > 0) {
			throw new ClientError(
				`${provenDatabase(args.databaseName, staged)} has ${outsideRoots} blob reference(s) outside its blob paths, which no restore installs, whatever accept_unverified_blobs says`,
				409
			);
		}
		if (blobIntegrity === 'failed' && !args.acceptUnverifiedBlobs) {
			const failures = assessment.failures
				.map((failure) => `${failure.table} ${JSON.stringify(failure.id)}: ${failure.state}`)
				.join('; ');
			throw new ClientError(
				options.engineOnly
					? `${provenDatabase(args.databaseName, staged)} references blob files that are not in this instance's blob paths, and the ${source} carries none, since it was made with exclude_blobs (${failures}); ${options.resumed ? 'put the missing blob files back and resume again, or withdraw the restore with cancel=true and send the archive again with accept_unverified_blobs=true' : 'rerun with accept_unverified_blobs=true to restore it with those blobs missing'}`
					: `${provenDatabase(args.databaseName, staged)} references blob files the ${source} does not contain (${failures}); ${options.noManifest ? "if it was made with exclude_blobs, rerun with allow_engine_only=true to keep this database's blob files, or " : ''}rerun with accept_unverified_blobs=true to ${staged ? 'restore' : 'publish'} it anyway${options.noManifest ? ', which replaces the blob files here with the none it carries' : ''}`,
				409
			);
		}
		// a counter seeded from the files on disk alone would hand out ids these records, or their history,
		// reference. A managed backup's blob snapshot holds every file its history kept, so only an archive's
		// first proof (before the database closes) or an engine-only restore reads that history for the floor.
		const auditStore = (generation.rootStore as any).auditStore;
		const readHistory = !options.recheck && (staged || options.engineOnly);
		if (readHistory) reportStep('checking the retained history');
		const countHistory = rowCounter('checking the retained history');
		await raiseBlobFileIdFloor(
			auditStore,
			Math.max(
				assessment.highestFileId,
				readHistory
					? await highestAuditedBlobFileId(
							auditStore,
							checkOrigin &&
								((auditRecord) => {
									countHistory();
									checkOrigin(auditRecord.nodeId);
									checkRefs(auditRecord.previousAdditionalAuditRefs);
								})
						)
					: 0
			)
		);
		if (joinRefusal) throw new ClientError(joinRefusal, 409);
		const blobs: RestoreEvidence['blobs'] =
			blobIntegrity === 'failed'
				? { blob_integrity: 'unverified', waived: true, ...assessment }
				: { blob_integrity: blobIntegrity, ...assessment };
		if (options.scanEveryStore) reportStep('checking the remaining stores');
		const storesRead = options.scanEveryStore ? scanRemainingStores(args, generation, staged) : undefined;
		await (generation.rootStore as any).flush?.();
		evidence = {
			tables: Object.keys(generation.tables),
			required_stores: Object.fromEntries(generation.requiredStores),
			replay,
			blobs,
			durability: directoryFsyncSupported(args.databasePath) ? 'full' : 'no-directory-fsync',
			...(storesRead ? { stores_read: storesRead } : {}),
		};
	} catch (error) {
		closeRestoredGeneration(args.databasePath, generation);
		throw error;
	}
	const closeFailures = closeRestoredGeneration(args.databasePath, generation);
	if (closeFailures.length > 0) {
		throw new AggregateError(closeFailures, `${provenDatabase(args.databaseName, staged)} did not close cleanly`);
	}
	return evidence;
}

/**
 * An engine-only archive, proven with its references checked, read only, against `liveRoots`. It is opened
 * over placeholder roots that do not exist, so nothing the proof runs can write or remove a live blob.
 */
function proveAgainstLiveBlobs(
	args: ApplyAndProveArgs,
	stagingDir: string,
	liveRoots: string[],
	firstProof: boolean
): Promise<RestoreEvidence> {
	const blobRoots = liveRoots.map((_, index) => join(stagingDir, 'no-blobs', String(index)));
	return prove(
		{ ...args, blobRoots },
		{
			blobRoots,
			scanEveryStore: firstProof,
			recheck: !firstProof,
			source: 'archive',
			engineOnly: true,
			checkBlobsIn: liveRoots,
		}
	);
}

function proveStagedBlobs(args: ApplyAndProveArgs, record: StagedRecord): Promise<RestoreEvidence> {
	const blobRoots = record.parts
		.filter((part) => part.kind === 'blobs')
		.sort((a, b) => a.index! - b.index!)
		.map((part) => part.staged);
	return prove({ ...args, blobRoots }, { blobRoots, scanEveryStore: true, noManifest: record.manifest === null });
}

/** `path`, under the root at an index of `from`, moved under the root at the same index of `to`; undefined under none. */
function inRootsOf(path: string, from: string[], to: string[]): string | undefined {
	for (const [index, root] of from.entries()) {
		const within = relative(root, path);
		if (within && !within.startsWith('..') && !isAbsolute(within)) return join(to[index], within);
	}
}

/**
 * The blob assessment reads only each table's primary store, so the index, catalogue and default
 * stores are read here, to their end: RocksDB checks each block's checksum as it reads it. A column
 * family no opened store covers — a table's leftover, say — is opened by name and read the same way.
 */
function scanRemainingStores(args: ApplyAndProveArgs, generation: RestoredGeneration, staged: boolean): string[] {
	const scanned = new Set<unknown>(Object.values(generation.tables).map((table: any) => table.primaryStore));
	const covered = new Set<string>();
	const read: string[] = [];
	const readToEnd = (store: any, name: string) => {
		try {
			for (const _key of store.getRange({ values: false, snapshot: false, readaheadSize: BULK_SCAN_READAHEAD_BYTES }));
		} catch (error) {
			throw new Error(`${provenDatabase(args.databaseName, staged)} could not read its store '${name}'`, {
				cause: error,
			});
		}
	};
	for (const store of [generation.rootStore, ...generation.openedStores] as any[]) {
		covered.add(store.name);
		if (scanned.has(store)) continue;
		scanned.add(store);
		readToEnd(store, store.name);
		read.push(store.name);
	}
	const path = resolve(args.databasePath);
	const uncovered = new Set(
		getRegistryStatus()
			.filter((instance) => resolve(instance.path) === path)
			.flatMap((instance) => Object.keys(instance.columnFamilies ?? {}))
			.filter((family) => !covered.has(family))
	);
	for (const family of uncovered) {
		let store: any;
		try {
			// keys as raw bytes: what the family holds is not known to any table here
			store = openRocksDatabase(args.databasePath, { name: family, keyEncoding: 'binary', disableWAL: false } as any);
		} catch (error) {
			throw new Error(`${provenDatabase(args.databaseName, staged)} could not open its store '${family}'`, {
				cause: error,
			});
		}
		let readError: unknown;
		try {
			readToEnd(store, family);
			read.push(family);
		} catch (error) {
			readError = error;
		}
		try {
			store.close();
		} catch (error) {
			// a damaged family can fail its close as well; the read is what names the damage
			readError ??= new Error(`${provenDatabase(args.databaseName, staged)} could not close its store '${family}'`, {
				cause: error,
			});
		}
		if (readError) throw readError;
	}
	return read;
}

/** Every transaction log the archive carries must be whole: a backup snapshot is clean end to end. */
async function validateTransactionLogs(databasePath: string): Promise<void> {
	const logsDir = join(databasePath, 'transaction_logs');
	if (!existsSync(logsDir)) return;
	for (const entry of await readdir(logsDir, { withFileTypes: true })) {
		// dot-entries are the binding's own bookkeeping, not log stores
		if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
		const result: any = await validateTransactionLogStore(join(logsDir, entry.name), { strict: true });
		if (!result.valid) {
			const errors = [...(result.errors ?? []), ...(result.files ?? []).flatMap((file: any) => file.errors ?? [])];
			throw new ClientError(
				`The archive's transaction log '${entry.name}' is not valid: ${errors.join('; ') || 'invalid framing'}`
			);
		}
	}
}

function reservedDirectoryParent(path: string): string {
	let ancestor = path;
	while (basename(ancestor) !== RESTORE_META_DIR && dirname(ancestor) !== ancestor) ancestor = dirname(ancestor);
	return dirname(ancestor);
}

interface ProveStagedArgs {
	stagingDir: string;
	databaseName: string;
	acceptUnverifiedBlobs?: boolean;
	/** The archive is another node's database and this node joins its cluster from it. */
	join?: SnapshotJoinIdentity;
}

/**
 * Proves a staged archive where it sits, with the target still serving: the restore proof, run against
 * the staged parts and never the live roots, and then every store read to its end. What it proved is
 * recorded in `staged.json`, which a later swap checks before it destroys anything. An engine-only
 * archive's references are checked against the live roots now, and again by the swap once the database
 * is closed.
 */
async function proveStaged(args: ProveStagedArgs): Promise<Pick<StagedRecord, 'generation' | 'evidence'>> {
	const { isEngineOnly, readStagedRecord, writeStagedRecord, withIdentities } = await import('./archiveStaging.ts');
	const record = readStagedRecord(args.stagingDir, args.databaseName);
	if (record.state === 'proven') return { generation: record.generation, evidence: record.evidence };
	const databasePath = record.parts[0].staged;
	if (!existsSync(join(databasePath, 'CURRENT'))) {
		throw new ClientError('The archive holds no Harper database (it has no RocksDB CURRENT file)');
	}
	reportStep('checking the transaction logs');
	await validateTransactionLogs(databasePath);
	let joined: SnapshotJoin | undefined;
	if (args.join) {
		reportStep('stamping the join');
		try {
			const dead = record.manifest?.dead_copy_reservations;
			joined = await stampSnapshotJoin(databasePath, {
				...args.join,
				deadCopyReservations: Array.isArray(dead) ? dead : undefined,
			});
		} catch (error) {
			if (error instanceof SnapshotJoinRefused)
				throw error.retryable ? new ServerError(error.message, 503) : new ClientError(error.message, 409);
			throw error;
		}
	}
	const generation = await stampDatabaseDirectory(databasePath, { carriesLog: true });
	const proveArgs: ApplyAndProveArgs = {
		databaseName: args.databaseName,
		sourceDatabase: args.databaseName,
		databasePath,
		backupDir: '',
		blobRoots: [],
		probe: false,
		interrupted: false,
		acceptUnverifiedBlobs: args.acceptUnverifiedBlobs,
		joined,
	};
	const evidence = isEngineOnly(record)
		? await proveAgainstLiveBlobs(proveArgs, args.stagingDir, getBlobPathsForDatabaseName(args.databaseName), true)
		: await proveStagedBlobs(proveArgs, record);
	reportStep('syncing to disk');
	for (const part of record.parts) {
		// through the reserved directory's parent, whose entry for it may be as new as this restore
		const through = reservedDirectoryParent(part.staged);
		await fsyncTree(part.staged, through);
		await fsyncTree(dirname(part.previous), through);
	}
	const proven: StagedRecord = {
		...record,
		state: 'proven',
		parts: withIdentities(record.parts),
		generation,
		evidence: evidence as unknown as Record<string, unknown>,
		proven_at: Date.now(),
	};
	writeStagedRecord(args.stagingDir, proven);
	reportStep(undefined);
	return { generation, evidence: proven.evidence };
}

/**
 * The staged branch of apply-and-prove: verify that the proven parts are still staged or already
 * installed and still belong where configuration puts them, rename each into place, then check that
 * every part is the directory the staged proof recorded and that what opens at the destination is the
 * generation it stamped. An engine-only archive installs its engine part alone, after its references
 * are checked again against the blob roots here, unless its staged proof found none: the staged engine
 * part cannot gain one.
 */
async function applyStagedAndProve(args: ApplyAndProveArgs): Promise<RestoreEvidence> {
	const { isEngineOnly, readStagedRecord, verifyStagedSwap, applyStagedSwap, assertStagedSwapInstalled } =
		await import('./archiveStaging.ts');
	const checksLiveBlobs = (record: StagedRecord) =>
		isEngineOnly(record) && (record.evidence as any)?.blobs?.references !== 0;
	let rechecked: RestoreEvidence | undefined;
	const record = await inPhase('verify', async () => {
		const read = readStagedRecord(args.stagingDir!, args.databaseName);
		verifyStagedSwap(read, args.databasePath, args.blobRoots);
		// closed and fenced, nothing removes a blob file this finds before the swap
		const engine = read.parts[0].staged;
		if (checksLiveBlobs(read) && existsSync(engine)) {
			rechecked = await proveAgainstLiveBlobs(
				{ ...args, databasePath: engine },
				args.stagingDir!,
				args.blobRoots,
				false
			);
		}
		return read;
	});
	if (args.probe) await inPhase('probe', () => probeEngineLock(args.databaseName, args.databasePath));
	await inPhase('apply', async () => {
		await announceDestruction();
		applyStagedSwap(record);
	});
	return inPhase('prove', async () => {
		const installedParts = assertStagedSwapInstalled(record);
		const generation = openRestoredGeneration(args.databasePath, args.databaseName);
		let opened: DatabaseGeneration | undefined;
		try {
			assertTablesLoaded(generation, provenDatabase(args.databaseName), 'archive');
			opened = getDatabaseGeneration((generation.rootStore as any).auditStore);
			if (!opened || opened.id !== record.generation?.id) {
				throw new Error(
					`The installed ${args.databaseName} database is not the generation the staged proof stamped (${opened?.id ?? 'none'}, expected ${record.generation?.id})`
				);
			}
		} catch (error) {
			closeRestoredGeneration(args.databasePath, generation);
			throw error;
		}
		const failures = closeRestoredGeneration(args.databasePath, generation);
		if (failures.length > 0) {
			throw new AggregateError(failures, `The restored ${args.databaseName} database did not close cleanly`);
		}
		const staged = record.evidence as unknown as RestoreEvidence;
		if (checksLiveBlobs(record) && !rechecked) {
			// resumed after the engine part was installed
			rechecked = await prove(args, { source: 'archive', engineOnly: true, recheck: true, resumed: true });
		}
		// A wall-clock epoch after the swap is past every key the old writer issued while its keys stayed behind the
		// wall clock; the id must stay the staged proof's, which a retry checks. Keys carry fractional milliseconds.
		await stampDatabaseDirectory(args.databasePath, {
			carriesLog: true,
			generation: { id: opened!.id, epoch: Math.max(opened!.epoch, Date.now() + 1) },
		});
		return {
			...staged,
			...(rechecked ? { blobs: rechecked.blobs } : {}),
			installed_parts: installedParts,
			durability: directoryFsyncSupported(args.databasePath) ? 'full' : 'no-directory-fsync',
		};
	});
}

export async function runRestoreChildCommand(command: RestoreChildCommand, args: any): Promise<unknown> {
	switch (command) {
		case 'verify':
			await verifyBackupFiles(
				args.backupDir,
				args.backupId,
				args.manifest,
				args.databaseName,
				args.verifyWithChecksum,
				args.verifyTables
			);
			return { ok: true };
		case 'apply-and-prove':
			return applyAndProve(args);
		case 'prove-staged':
			return proveStaged(args);
		case 'pre-restore-backup':
			return {
				backupId: await createPreRestoreBackup(args.databaseName, args.databasePath, args.backupDir, args.operationId),
			};
		default:
			throw new Error(`Unknown restore child command ${command}`);
	}
}
