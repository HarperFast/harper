import { createHash } from 'node:crypto';
import { setImmediate, setTimeout } from 'node:timers/promises';
import { RocksDatabase } from '@harperfast/rocksdb-js';
import { databases, requiredStoreNames, resetDatabases, tables, type Table } from './databases.ts';
import { transaction } from './transaction.ts';
import { ServerError } from '../utility/errors/hdbError.ts';
import type { DatabaseTransaction } from './DatabaseTransaction.ts';

export const DATA_LOADER_HASH_TABLE = 'hdb_dataloader_hash';
const DEFAULT_TABLES = 'dataLoader:defaultTables';
const SEED_LOCK = 'dataLoader:checkpoint';

// Bind the hash snapshot to the checkpoint across workers. Release before copying any blobs or hashes.
export async function withSeedLock<T>(root: unknown, run: () => Promise<T>): Promise<T> {
	if (!(root instanceof RocksDatabase)) return run();
	const deadline = performance.now() + 30000;
	while (!root.tryLock(SEED_LOCK)) {
		if (performance.now() >= deadline) throw new ServerError('Timed out waiting for a data loader batch or checkpoint');
		await setTimeout(5);
	}
	try {
		return await run();
	} finally {
		root.unlock(SEED_LOCK);
	}
}

// Legacy keys contain literal record IDs and can already be at the store's key size limit.
function branchHashKey(id: string): string {
	return id.includes(':') ? 'dataLoader:legacy:' + createHash('sha256').update(id).digest('hex') : 'dataLoader:' + id;
}

function catalogNames(registry: typeof tables) {
	const catalog = Object.values(registry ?? {})[0]?.dbisDB;
	return catalog ? new Set(requiredStoreNames(catalog).keys()) : new Set(Object.keys(registry ?? {}));
}

export function captureSeedHashes() {
	let source = databases.system?.[DATA_LOADER_HASH_TABLE];
	if (!source && catalogNames(databases.system).has(DATA_LOADER_HASH_TABLE)) {
		source = resetDatabases().system[DATA_LOADER_HASH_TABLE];
		if (!source) throw new ServerError('Could not open the data loader hash table');
	}
	if (!source) return;
	const defaults = [...catalogNames(tables)];
	// Starting the iterator pins its snapshot. The digest includes the database name, so there is
	// no per-database range. Drain it in bounded transactions only after linking the blobs.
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

function writeHash(root: RocksDatabase, key: string, value: string | SeedIntent) {
	try {
		root.putSync(key, value);
	} catch {
		throw new BranchHashWriteError('Could not persist the branch seed hash');
	}
}

export function branchHashTable(root: RocksDatabase) {
	const defaults = new Set<string>(root.getSync(DEFAULT_TABLES));
	return {
		hasDefaultTable: (name: string) => defaults.has(name),
		get(id: string, row?: Record<string, any>) {
			const saved = root.getSync(branchHashKey(id));
			if (typeof saved === 'string') return { hash: saved };
			if (!saved) return;
			const version = row.getUpdatedTime();
			if (version === saved.previousVersion) return { hash: saved.previousHash };
			if (version === saved.version || (saved.committed && version > saved.version)) return { hash: saved.hash };
			// A failed attempt must never grant permission to overwrite a later, unrelated insert.
			return { hash: null };
		},
	};
}

export type SaveHash = (
	key: string,
	hash: string,
	previous?: { row: Record<string, any>; hash: string }
) => void | Promise<void>;

// A transaction-scoped lock orders the seed before a plain edit made after our read. Write the
// intent before commit, so even after a crash the new digest only applies to the reserved version.
export async function seedBranchRecord(
	root: RocksDatabase,
	target: Table,
	id: any,
	load: (save: SaveHash) => Promise<unknown>
) {
	let pending: { key: string; intent: SeedIntent } | undefined;
	const result = await transaction({}, async (txn) => {
		await target.lock(id);
		return load((key, hash, previous) => {
			if (previous?.hash === hash) {
				writeHash(root, branchHashKey(key), hash);
				return;
			}
			const version = (txn as DatabaseTransaction).timestamp;
			if (!version) throw new BranchHashWriteError('The branch seed has no reserved version');
			const intent = { version, hash, previousVersion: previous?.row.getUpdatedTime(), previousHash: previous?.hash };
			pending = { key: branchHashKey(key), intent };
			writeHash(root, pending.key, intent);
		});
	});
	// After a successful write, a user adding unrelated fields may advance the row version.
	if (pending && target.primaryStore.getEntry(id)?.version === pending.intent.version)
		writeHash(root, pending.key, { ...pending.intent, committed: true });
	return result;
}
