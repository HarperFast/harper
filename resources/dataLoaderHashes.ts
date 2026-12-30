import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { setImmediate, setTimeout as delay } from 'node:timers/promises';
import { toBufferKey } from 'ordered-binary';
import { RocksDatabase, type Transaction as RocksTransaction } from '@harperfast/rocksdb-js';
import {
	databases,
	databaseDropRecoveryPending,
	databaseStorageExists,
	getDatabaseCatalog,
	requiredStoreNames,
	resetDatabases,
	throwIfUnloadedDatabaseHeldByRestore,
	type Table,
} from './databases.ts';
import { resolveAuditPosition } from './crdt.ts';
import { DEFAULT_DATABASE_NAME } from '../utility/hdbTerms.ts';
import { entryMap } from './RecordEncoder.ts';
import { isReadOnlyMode, readOnlyModeError } from './readOnlyMode.ts';
import { COMMIT_BRANCH_SEED } from './Table.ts';
import { transaction } from './transaction.ts';
import { ClientError, ServerError } from '../utility/errors/hdbError.ts';
import type { DatabaseTransaction } from './DatabaseTransaction.ts';

export const DATA_LOADER_HASH_TABLE = 'hdb_dataloader_hash';
const DEFAULT_TABLES = 'dataLoader:defaultTables';
const SEED_LOCK = 'dataLoader:checkpoint';

export async function withSeedLock<T>(
	root: unknown,
	run: () => Promise<T>,
	{ timeoutMs = 10 * 60 * 1000, cancelled }: { timeoutMs?: number; cancelled?: () => boolean } = {}
): Promise<T> {
	if (!(root instanceof RocksDatabase)) return run();
	// Bound one checkpoint or batch like a branch claim. A native unlock callback can't be
	// cancelled on timeout and would keep a waiting worker alive until the stalled holder exits.
	const deadline = performance.now() + timeoutMs;
	let pause = 1;
	while (true) {
		if (cancelled?.())
			throw new BranchHashWriteError('Seed load cancelled. Other records in this file may have committed.', 503);
		if (root.tryLock(SEED_LOCK)) break;
		if (performance.now() >= deadline)
			throw new BranchHashWriteError(
				'Timed out waiting for the data loader or checkpoint. Other records in this file may have committed.',
				503
			);
		await delay(pause);
		pause = Math.min(16, pause * 2);
	}
	try {
		return await run();
	} finally {
		root.unlock(SEED_LOCK);
		await setImmediate();
	}
}

// Legacy keys contain literal record IDs and can already be at the store's key size limit.
function branchHashKey(id: string): string {
	return id.includes(':') ? 'dataLoader:legacy:' + createHash('sha256').update(id).digest('hex') : 'dataLoader:' + id;
}

function catalogNames(database: string) {
	if (!databases[database] && !resetDatabases()[database]) {
		throwIfUnloadedDatabaseHeldByRestore(database);
		if (databaseStorageExists(database) || databaseDropRecoveryPending(database))
			throw new ServerError('Cannot capture seed hashes while the ' + database + ' catalog is unavailable', 503);
		return new Set<string>();
	}
	return new Set(requiredStoreNames(getDatabaseCatalog(database)).keys());
}

export function captureSeedHashes() {
	let source = databases.system?.[DATA_LOADER_HASH_TABLE];
	if (!source && catalogNames('system').has(DATA_LOADER_HASH_TABLE)) {
		source = resetDatabases().system?.[DATA_LOADER_HASH_TABLE];
		if (!source) throw new ServerError('Could not open the data loader hash table');
	}
	if (!source) return;
	const defaults = [...catalogNames(DEFAULT_DATABASE_NAME)];
	// Acquire the snapshot under the checkpoint lock. The digest hides the database name, so there is no per-database range.
	const iterator = source.primaryStore.getRange({ start: true, snapshot: true })[Symbol.iterator]();
	let entry = iterator.next();
	return {
		close: () => iterator.return?.(),
		async copyTo(root: RocksDatabase, progress: () => void) {
			root.putSync(DEFAULT_TABLES, defaults);
			while (!entry.done) {
				const copied = root.transactionSync((txn) => {
					for (let n = 0; n < 512 && !entry.done; n++, entry = iterator.next()) {
						const { key, value } = entry.value;
						if (typeof key !== 'string' || !(key.includes(':') || key.length === 64)) continue;
						if (typeof value?.hash === 'string' && value.hash.length === 64)
							txn.putSync(branchHashKey(key), value.hash);
					}
					return true;
				});
				if (copied !== true) throw new ServerError('Could not copy data loader hashes');
				progress();
				if (!entry.done) await setImmediate();
			}
		},
	};
}

interface SeedIntent {
	version: number;
	hash: string;
	previousVersion?: number;
	previousHash?: string;
	committed?: boolean;
}

export class BranchHashWriteError extends ServerError {}

function writeHash(root: RocksDatabase, key: string, value: string | SeedIntent, transaction?: RocksTransaction) {
	try {
		root.putSync(key, value, { transaction });
	} catch (error) {
		const code = typeof error?.code === 'string' && /^[A-Z_0-9]+$/.test(error.code) ? ' (' + error.code + ')' : '';
		throw new BranchHashWriteError(
			'Could not persist the branch seed hash' + code + '. Other records in this file may have committed.'
		);
	}
}

// Replay can restore the row without its confirmation. Follow committed predecessors only:
// a log scan can also find an aborted attempt from before abort markers were enabled.
function recoveredHash(target: Table, recordId: any, entry, saved: SeedIntent) {
	let { version, nodeId, additionalAuditRefs } = entry;
	const { auditStore, tableId } = target;
	// Never hold a whole batch for an unbounded history walk. If proof is missing, preserve the row.
	for (let depth = 0; auditStore && depth < 64; depth++) {
		if (
			version === saved.version ||
			version === saved.previousVersion ||
			version < (saved.previousVersion ?? saved.version)
		)
			break;
		const head = resolveAuditPosition(auditStore, tableId, recordId, version, nodeId, additionalAuditRefs);
		const record = auditStore.getSync(head.txnLogKey, tableId, recordId, head.nodeId, true);
		if (!record || record.version !== version || !(record.previousVersion < version)) return null;
		version = record.previousVersion;
		nodeId = record.previousNodeId;
		additionalAuditRefs = record.previousAdditionalAuditRefs;
	}
	if (version === saved.version) return saved.hash;
	return version === saved.previousVersion ? (saved.previousHash ?? null) : null;
}

export function branchHashTable(root: RocksDatabase, target: Table) {
	const defaults = new Set<string>(root.getSync(DEFAULT_TABLES));
	return {
		hasDefaultTable: (name: string) => defaults.has(name),
		get(id: string, row?: Record<string, any>, recordId?: any) {
			const saved = root.getSync(branchHashKey(id));
			if (typeof saved === 'string') return { hash: saved };
			if (!saved) return;
			const entry = entryMap.get(row);
			if (!entry) return { hash: null };
			if (saved.committed && entry.version !== saved.previousVersion) return { hash: saved.hash };
			const hash = recoveredHash(target, recordId, entry, saved);
			if (hash && !isReadOnlyMode()) writeHash(root, branchHashKey(id), hash);
			return { hash };
		},
	};
}

export type SaveHash = (key: string, hash: string, previous?: { row: Record<string, any>; hash: string }) => void;

export async function seedBranchRecord(
	root: RocksDatabase,
	target: Table,
	id: any,
	load: (save: SaveHash) => Promise<unknown>
) {
	// A read-only restart can compare unchanged seeds, but can't lock rows or upgrade legacy keys.
	if (isReadOnlyMode()) {
		return load((_key, hash, previous) => {
			if (previous?.hash !== hash) throw readOnlyModeError();
		});
	}
	let pending: { key: string; intent: SeedIntent } | undefined;
	let original: Record<string, any> | undefined;
	const context = {
		transaction: undefined,
		[COMMIT_BRANCH_SEED](store, key, current, txn) {
			if (!pending || store !== target.primaryStore || !toBufferKey(key).equals(toBufferKey(id))) return;
			if (!isDeepStrictEqual(current ?? null, original ?? null))
				throw new ClientError('The branch row changed while checking seed ownership', 409);
			writeHash(root, pending.key, { ...pending.intent, committed: true }, txn);
		},
	};
	return transaction(context, async (txn) => {
		try {
			await target.lock(Array.isArray(id) ? { id } : id, { scope: 'node' });
		} catch (error) {
			if (error instanceof ClientError && error.statusCode === 400) throw error;
			throw new BranchHashWriteError(
				'Could not lock the branch seed row. Other records in this file may have committed.',
				error.statusCode
			);
		}
		return load((key, hash, previous) => {
			if (previous?.hash === hash) {
				writeHash(root, branchHashKey(key), hash);
				return;
			}
			const version = (txn as DatabaseTransaction).timestamp;
			if (!version)
				throw new BranchHashWriteError('Missing seed version. Other records in this file may have committed.');
			original = previous?.row;
			const intent = { version, hash, previousVersion: entryMap.get(original)?.version, previousHash: previous?.hash };
			pending = { key: branchHashKey(key), intent };
			writeHash(root, pending.key, intent);
		});
	});
}
