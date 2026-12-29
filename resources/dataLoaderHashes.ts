import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { setImmediate } from 'node:timers/promises';
import { RocksDatabase } from '@harperfast/rocksdb-js';
import { databases, getDatabaseCatalog, requiredStoreNames, resetDatabases, type Table } from './databases.ts';
import { DEFAULT_DATABASE_NAME } from '../utility/hdbTerms.ts';
import { entryMap } from './RecordEncoder.ts';
import { CHECK_BRANCH_SEED_BASE } from './Table.ts';
import { transaction } from './transaction.ts';
import { ClientError, ServerError } from '../utility/errors/hdbError.ts';
import type { DatabaseTransaction } from './DatabaseTransaction.ts';

export const DATA_LOADER_HASH_TABLE = 'hdb_dataloader_hash';
const DEFAULT_TABLES = 'dataLoader:defaultTables';
const SEED_LOCK = 'dataLoader:checkpoint';

export async function withSeedLock<T>(root: unknown, run: () => Promise<T>): Promise<T> {
	if (!(root instanceof RocksDatabase)) return run();
	while (true) {
		const released = Promise.withResolvers<void>();
		if (root.tryLock(SEED_LOCK, released.resolve)) break;
		// A terminated worker may never run its finally. Bound a single stalled holder, not the queue.
		const timer = setTimeout(
			() => released.reject(new ServerError('Stalled data loader batch or checkpoint', 503)),
			10 * 60 * 1000
		);
		try {
			await released.promise;
		} finally {
			clearTimeout(timer);
		}
	}
	try {
		return await run();
	} finally {
		root.unlock(SEED_LOCK);
		// Give queued native callbacks a turn before a multi-batch file can take the lock again.
		await setImmediate();
	}
}

// Legacy keys contain literal record IDs and can already be at the store's key size limit.
function branchHashKey(id: string): string {
	return id.includes(':') ? 'dataLoader:legacy:' + createHash('sha256').update(id).digest('hex') : 'dataLoader:' + id;
}

function catalogNames(database: string) {
	return databases[database] ? new Set(requiredStoreNames(getDatabaseCatalog(database)).keys()) : new Set<string>();
}

export function captureSeedHashes() {
	let source = databases.system?.[DATA_LOADER_HASH_TABLE];
	if (!source && catalogNames('system').has(DATA_LOADER_HASH_TABLE)) {
		source = resetDatabases().system[DATA_LOADER_HASH_TABLE];
		if (!source) throw new ServerError('Could not open the data loader hash table');
	}
	if (!source) return;
	const defaults = [...catalogNames(DEFAULT_DATABASE_NAME)];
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
	} catch (error) {
		const code = typeof error?.code === 'string' && /^[A-Z_0-9]+$/.test(error.code) ? ' (' + error.code + ')' : '';
		throw new BranchHashWriteError(
			'Could not persist the branch seed hash' + code + '. Other records in this batch may have committed.'
		);
	}
}

export function branchHashTable(root: RocksDatabase, target: Table) {
	const defaults = new Set<string>(root.getSync(DEFAULT_TABLES));
	return {
		hasDefaultTable: (name: string) => defaults.has(name),
		async get(id: string, row?: Record<string, any>, recordId?: any) {
			const saved = root.getSync(branchHashKey(id));
			if (typeof saved === 'string') return { hash: saved };
			if (!saved) return;
			const version = entryMap.get(row)?.version;
			if (!version) return { hash: null };
			if (version === saved.previousVersion) return { hash: saved.previousHash };
			if (version >= saved.version) {
				if (saved.committed) return { hash: saved.hash };
				// A commit can be followed by an unrelated edit before the confirmation is durable.

				if (
					version === saved.version ||
					(await target.getHistoryOfRecord(recordId)).some(
						(entry) => entry.version === saved.version && (entry.type === 'put' || entry.type === 'patch')
					)
				) {
					writeHash(root, branchHashKey(id), { ...saved, committed: true });
					return { hash: saved.hash };
				}
			}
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

export async function seedBranchRecord(
	root: RocksDatabase,
	target: Table,
	id: any,
	load: (save: SaveHash) => Promise<unknown>
) {
	let pending: { key: string; intent: SeedIntent } | undefined;
	let original: Record<string, any> | undefined;
	const context = {
		transaction: undefined,
		[CHECK_BRANCH_SEED_BASE](store, key, current) {
			if (
				pending &&
				store === target.primaryStore &&
				isDeepStrictEqual(key, id) &&
				!isDeepStrictEqual(current ?? null, original ?? null)
			)
				throw new ClientError('The branch row changed while checking seed ownership', 409);
		},
	};
	const result = await transaction(context, async (txn) => {
		try {
			await target.lock(id, { scope: 'node' });
		} catch (error) {
			throw new BranchHashWriteError(
				'Could not lock the branch seed row. Other records in this batch may have committed.',
				error.statusCode
			);
		}
		return load((key, hash, previous) => {
			if (previous?.hash === hash) {
				writeHash(root, branchHashKey(key), hash);
				return;
			}
			const version = (txn as DatabaseTransaction).timestamp;
			if (!version) throw new BranchHashWriteError('The branch seed has no reserved version');
			original = previous?.row;
			const intent = { version, hash, previousVersion: entryMap.get(original)?.version, previousHash: previous?.hash };
			pending = { key: branchHashKey(key), intent };
			writeHash(root, pending.key, intent);
		});
	});
	// After a successful write, a user adding unrelated fields may advance the row version.
	if (pending && target.primaryStore.getEntry(id)?.version === pending.intent.version)
		writeHash(root, pending.key, { ...pending.intent, committed: true });
	return result;
}
