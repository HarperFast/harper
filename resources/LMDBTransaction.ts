import {
	DatabaseTransaction,
	confirmsNothing,
	databaseCommitsSuspended,
	databaseLiveHoldReason,
	closeWriteInstance,
	deferForCommitInFlight,
	describeCommitIdentity,
	validateWrite,
	shouldSpareCommitPhase,
	requestAbortedError,
	transactionOpenTooLongError,
	confirmReplicationAfterCommit,
	writeConfirmationDefaultConfigured,
	explicitConfirmation,
	registeredReplicationConfirmation,
	settleCommitCompletions,
	type CommitOptions,
	type TransactionWrite,
	type CommitResolution,
} from './DatabaseTransaction.ts';
import {
	captureUnusedBlobs,
	cleanupUnusedBlobs,
	collectRetainedFileIds,
	endUnusedBlobCapture,
	holdReferencedBlobs,
} from './blob.ts';
import { HAS_BLOBS } from './auditStore.ts';
import {
	ServerError,
	DatabaseClosingError,
	DatabaseShardingHeldError,
	withoutReplicationUnconfirmed,
} from '../utility/errors/hdbError.ts';
import { getNextMonotonicTime } from '../utility/lmdb/commonUtility.ts';
import * as harperLogger from '../utility/logging/harper_logger.ts';
import type { Context } from './ResourceInterface.ts';
import type { Entry } from './RecordEncoder.ts';
import { Transaction as RocksTransaction } from '@harperfast/rocksdb-js';
import type { RootDatabaseKind } from './databases.ts';

const MAX_OPTIMISTIC_SIZE = 100;
const storesRowAgain = (write: TransactionWrite) => write.fullUpdate === false || write.keepsRow;
const trackedTxns = new Set<DatabaseTransaction>();
function latestAuditPosition(store: any): number | undefined {
	if (store) for (const key of store.getKeys({ start: Infinity, end: 1, reverse: true, limit: 1 })) return key;
}
export const TRANSACTION_STATE = {
	CLOSED: 0, // the transaction has been committed or aborted and can no longer be used for writes (if read txn is active, it can be used for reads)
	OPEN: 1, // the transaction is open and can be used for reads and writes
	LINGERING: 2, // the transaction has completed a read, but can be used for immediate writes
};

export class LMDBTransaction extends DatabaseTransaction {
	postCommitNotifications?: Set<() => void>;
	stagesWriteOnSave = false;
	#context: Context;
	writes: TransactionWrite[] = []; // the set of writes to commit if the conditions are met
	validated = 0;
	_timestamp = 0;
	declare next: DatabaseTransaction;
	declare stale: boolean;
	declare overloadChecked: boolean;
	open = TRANSACTION_STATE.OPEN;
	get requestedConfirmationCount(): number {
		const explicit = explicitConfirmation(this.replicatedConfirmation);
		if (explicit !== undefined) return explicit;
		const root = this.root;
		// A root without a database passes its request to its first child; later database children use their own count.
		if (root && root.next === this && !root.db) {
			const requested = explicitConfirmation(root.replicatedConfirmation);
			if (requested !== undefined) return requested;
		}
		return this.configuredConfirmation();
	}

	renewIdleTimeout(): void {
		this.timeout = Math.max(txnExpiration, this.timeoutBudget ?? 0);
	}

	protected markNativeCommitSubmitted(): void {
		super.markNativeCommitSubmitted();
		this.timeout = Math.max(this.timeout || 0, txnExpiration, this.timeoutBudget ?? 0);
		trackedTxns.add(this);
	}

	protected nativeCommitAttemptEnded(): void {
		if (!this.readTxn) trackedTxns.delete(this);
	}

	getReadTxn(): any {
		this.renewIdleTimeout();
		if (this.stale) this.stale = false;
		if (this.readTxn) {
			this.readTxnRefCount = (this.readTxnRefCount || 0) + 1;
			if ((this.readTxn as any).openTimer) (this.readTxn as any).openTimer = 0;
			return this.readTxn;
		}
		if (this.open !== TRANSACTION_STATE.OPEN) return; // can not start a new read transaction as there is no future commit that will take place, just have to allow the read to latest database state

		// Get a read transaction from lmdb-js; make sure we do this first, as it can fail, we don't want to leave the transaction in a bad state with readTxnsUsed > 0
		this.readTxn = (this.db as any).useReadTransaction();

		this.readTxnsUsed = 1;
		this.readTxnRefCount = 1;
		this.readTxnGeneration++;
		this.baseReadRefConsumed = false;
		if ((this.readTxn as any).openTimer) (this.readTxn as any).openTimer = 0;
		trackedTxns.add(this as any);
		return this.readTxn;
	}

	// `disableSnapshot` is accepted for parity with the RocksDB transaction, but LMDB has no
	// per-transaction snapshot toggle (its only lever is `snapshot: false` on `getRange`, which
	// throws on the dupSort secondary-index stores we use). So LMDB-backed reads always hold a
	// snapshot for now; `snapshot: false` queries are honored on RocksDB-backed tables.
	useReadTxn(_disableSnapshot?: boolean) {
		this.getReadTxn();
		if (this.readTxn) {
			(this.readTxn as any).use();
			this.readTxnsUsed++;
		}
		return this.readTxn;
	}

	doneReadTxn(generation = this.readTxnGeneration) {
		if (!this.readTxn || generation !== this.readTxnGeneration) return;
		if (this.readTxn instanceof RocksTransaction) {
			// TODO: Implement this for RocksDB
		} else {
			(this.readTxn as any).done();
		}
		if (--this.readTxnsUsed === 0) {
			// A submitted write remains monitor-visible after its separate read snapshot is released.
			// nativeCommitAttemptEnded() removes this enrollment once the outcome is known.
			if (!this.nativeCommitSubmitted) trackedTxns.delete(this as any);
			this.readTxn = null;
			this.readTxnRefCount = 0;
			this.baseReadRefConsumed = true;
			this.completeDeferredContextRelease();
		}
	}

	disregardReadTxn(): void {
		if (this.readTxnRefCount > 0 && --this.readTxnRefCount === 0 && this.readTxnsUsed === 1) {
			this.doneReadTxn();
		}
	}

	addWrite(operation: TransactionWrite): any {
		if (this.timedOut || this.postSubmitPoisoned) throw transactionOpenTooLongError();
		if (this.disconnected) throw requestAbortedError();
		if (this.open === TRANSACTION_STATE.LINGERING) {
			// if the transaction is lingering, it is already committed, so we need to commit the write immediately
			const immediateTxn = new ImmediateTransaction(this.db);
			// The throwaway owns this write, so it owns the request's cancellation too: this settled chain
			// would neither refuse on its behalf nor ever release a subscription taken for it.
			const root = this.root ?? this;
			immediateTxn.requestSignalSource = root.requestSignalSource;
			immediateTxn.requestSignal = root.requestSignal;
			immediateTxn.addWrite(operation);
			const result = immediateTxn.commit({}) as any;
			// Nothing may be sent back to this throwaway: the write is already committed, and its
			// durability is the promise below.
			operation.stagedIn = undefined;
			if (result?.then) {
				operation.promise = result;
			} else {
				operation.result = result;
			}
			return result;
		}
		this.admitRequestWrite();
		if (this.open === TRANSACTION_STATE.CLOSED) {
			throw new Error('Can not use a transaction that is no longer open');
		}

		if (operation.stagedIn === this && !operation.saved && this.ownedWrites?.has(operation)) return operation;
		this.linkWrite(operation);
		this.writes.push(operation); // standard path, add to current transaction
		(this.ownedWrites ??= new WeakSet()).add(operation);
		operation.stagedIn = this;
	}

	removeWrite(operation: TransactionWrite) {
		// a later write to the key must not count a removed one as its predecessor
		this.detachWrite(operation);
	}

	/**
	 * Resolves with information on the timestamp and success of the commit
	 */
	protected performCommit(options: CommitOptions = {}): any {
		const next = this.next;
		let result;
		try {
			result = this.performCommitAttempt(options);
		} catch (error) {
			this.abortCommitFailure(error, next);
		}
		if (typeof result?.then === 'function') return result.catch((error) => this.abortCommitFailure(error, next));
		return result;
	}

	/** Preserve the synchronous empty-commit path while the outer method funnels every failure once. */
	private performCommitAttempt(options: CommitOptions = {}): any {
		let rootStore;
		for (const write of this.writes) {
			if (write) {
				rootStore = write.store?.rootStore;
				break;
			}
		}
		const reason = this.isReplay ? undefined : databaseLiveHoldReason(rootStore);
		if (reason || databaseCommitsSuspended(rootStore, true)) {
			const database = rootStore?.databaseName ?? rootStore?.path ?? 'unknown';
			if (reason) throw new DatabaseShardingHeldError(database, reason);
			throw new DatabaseClosingError(database);
		}
		options = options || {};
		let txnTime = this.timestamp;
		if (!txnTime) txnTime = this.timestamp = options.timestamp || getNextMonotonicTime();
		if (!options.timestamp) options.timestamp = txnTime;
		const retries = options.retries || 0;
		// now validate
		if (this.validated < this.writes.length) {
			const start = this.validated;
			// record the number of writes that have been validated so if we re-execute
			// and the number is increased we can validate the new entries
			this.validated = this.writes.length;
			for (let i = start; i < this.validated; i++) {
				const write = this.writes[i];
				try {
					if (write) validateWrite(write, this.timestamp, this);
				} finally {
					closeWriteInstance(write);
				}
			}
			let hasBefore;
			for (let i = start; i < this.validated; i++) {
				const write = this.writes[i];
				if (!write) continue;
				if (write.before || write.beforeIntermediate) {
					hasBefore = true;
				}
			}
			// Now we need to let any "before" actions execute. These are calls to the sources,
			// and we want to follow the order of the source sequence so that later, more canonical
			// source writes will finish (with right to refuse/abort) before proceeeding to less
			// canonical sources.
			if (hasBefore) {
				// see `committing` in DatabaseTransaction (issue #2062)
				this.setCommitPhase(true);
				const stagedWrites = this.writes.length;
				return (async () => {
					try {
						for (let phase = 0; phase < 2; phase++) {
							let completion;
							for (let i = start; i < this.validated; i++) {
								const write = this.writes[i];
								if (!write) continue;
								const before = write[phase === 0 ? 'before' : 'beforeIntermediate'];
								if (before) {
									const nextCompletion = before();
									if (completion) {
										if (completion.push) completion.push(nextCompletion);
										else completion = [completion, nextCompletion];
									} else completion = nextCompletion;
								}
							}
							if (completion) await (completion.push ? Promise.all(completion) : completion);
						}
					} finally {
						this.setCommitPhase(false);
					}
					// aborted underneath us while parked above — see DatabaseTransaction's twin guard. A chain
					// poisoned after one of its stores submitted rides the cascade instead (abortAndPoison).
					if (!this.poisonedMidCommit) {
						if (this.timedOut) throw transactionOpenTooLongError();
						if (this.disconnected) throw requestAbortedError();
					}
					if (stagedWrites > 0 && this.writes.length === 0 && this.open === TRANSACTION_STATE.CLOSED)
						throw new ServerError('Transaction was aborted while its commit was waiting on pre-commit work', 500);
					return this.commit({ ...options, continuation: true, resumes: this });
				})();
			}
		}
		if (!retries && this.writes.some((write) => write)) this.renewChainForNativeCommit();
		// release the read snapshot so we don't keep it open longer than necessary
		if (!retries && !this.baseReadRefConsumed) {
			this.baseReadRefConsumed = true;
			this.doneReadTxn();
		}
		this.open = options?.doneWriting ? TRANSACTION_STATE.LINGERING : TRANSACTION_STATE.OPEN;
		let resolution;
		let conditionResolutions: Promise<boolean>[] | undefined;
		const completions = [];
		let commitCompletions: Promise<void>[];
		let unusedBlobs: ReturnType<typeof captureUnusedBlobs>;
		let committedLogPosition: number | undefined;
		let writeIndex = 0;
		this.writes = this.writes.filter((write) => write); // filter out removed entries
		this.postCommitNotifications?.clear();
		const doWrite = (write) => {
			let completion;
			write.stagedAudit = 'none';
			try {
				completion = write.commit(txnTime, write.entry, retries, undefined, this);
				write.saved = !write.skipped;
			} finally {
				closeWriteInstance(write);
			}
			if (write.skipped) write.stagedAudit = undefined;
			if (typeof completion?.then === 'function') {
				// the aggregating Promise.all is attached a turn or more later (after the conditional batch
				// or the exclusive transaction resolves), so handle rejection here to keep the gap from
				// producing an unhandled rejection; it still surfaces through that Promise.all
				completion.then(undefined, () => {});
				(commitCompletions ??= []).push(completion);
			}
		};
		const doWrites = (loadEntry?: (write: TransactionWrite) => Partial<Entry>) => {
			const releaseBlobs = this.isReplay
				? undefined
				: holdReferencedBlobs(
						this.writes,
						(write) => {
							if (!storesRowAgain(write)) return;
							const entry = loadEntry ? loadEntry(write) : write.entry;
							if (entry?.metadataFlags & HAS_BLOBS) return entry.value;
						},
						(write) => write.store.getEntry(write.key)?.value,
						this.sourceApply
					);
			try {
				for (const write of this.writes) {
					if (loadEntry) write.entry = loadEntry(write);
					doWrite(write);
				}
			} finally {
				releaseBlobs?.();
			}
			unusedBlobs = captureUnusedBlobs(this.writes);
			this.refuseUnconfirmable();
		};
		// this uses optimistic locking to submit a transaction, conditioning each write on the expected version
		const nextCondition = () => {
			const write = this.writes[writeIndex++];
			if (write) {
				if (write.key != null) {
					if (retries > 0 || !write.entry || (write.entry.metadataFlags & HAS_BLOBS && storesRowAgain(write))) {
						// If the first optimistic attempt failed, we need to try again with the very latest version. A write that
						// keeps its row's blobs takes them from the row stored now: this one's files can be gone, also when a
						// refill gave the row the same version.
						write.entry = write.store.getEntry(write.key);
					}

					const conditionResolution = (write.store as any).ifVersion(
						write.key,
						write.entry?.version ?? null,
						nextCondition
					);
					if (resolution) (conditionResolutions ??= [resolution]).push(conditionResolution);
					else resolution = conditionResolution;
				} else {
					nextCondition();
				}
			} else {
				doWrites();
			}
		};

		const db = this.db;
		// only commit if there are writes
		if (this.writes.length > 0) {
			// we also maintain a retry risk for the transaction, which is a measure of how likely it is that the transaction
			// will fail and retry due to contention. This is used to determine when to give up on optimistic writes and
			// use a real (async) transaction to get exclusive access to the data
			if (db?.retryRisk) db.retryRisk *= 0.99; // gradually decay the retry risk
			const requiresAbortableCommit = this.requestedConfirmationCount || this.hasExclusiveWrites;
			if (!requiresAbortableCommit && this.writes.length + (db?.retryRisk || 0) < MAX_OPTIMISTIC_SIZE >> retries) {
				this.markNativeCommitSubmitted();
				nextCondition();
				// the batch lands only if every condition held, and each promise reports only its own: an inner
				// new-key guard resolves true beside a failed outer one
				if (conditionResolutions) resolution = Promise.all(conditionResolutions).then((held) => held.every(Boolean));
				if (commitCompletions) {
					if (resolution) {
						resolution = Promise.resolve(resolution).then((committed) =>
							Promise.all(commitCompletions).then(() => committed)
						);
					} else {
						// Must resolve truthy or the conflict branch re-runs the writes.
						resolution = Promise.all(commitCompletions).then(() => true);
					}
				}
			} else {
				// Neither ifVersion nor transaction aborts earlier writes when its callback throws.
				// A child transaction keeps late placement/confirmation refusals atomic.
				this.markNativeCommitSubmitted();
				const store = this.writes[0].store;
				const runTransaction = requiresAbortableCommit ? store.childTransaction : store.transaction;
				const transactionResolution = runTransaction.call(store, () => {
					const auditStore = store.rootStore.auditStore;
					const beforePosition = requiresAbortableCommit ? latestAuditPosition(auditStore) : undefined;
					// we load latest data while in the transaction
					doWrites((write) => write.store.getEntry(write.key));
					if (this.confirmationCount) {
						const afterPosition = latestAuditPosition(auditStore);
						// This child holds the writer lock: a new audit key belongs to this batch, even
						// when non-owner placement omitted every primary row.
						if (afterPosition !== beforePosition) committedLogPosition = afterPosition;
					}
					return true; // success. always success
				});
				resolution = transactionResolution.then((committed) =>
					commitCompletions ? Promise.all(commitCompletions).then(() => committed) : committed
				);
			}
		}

		if (resolution) {
			return resolution.then((resolution) => {
				if (resolution) {
					const notifications = this.postCommitNotifications;
					this.postCommitNotifications = undefined;
					if (notifications)
						for (const notify of notifications) {
							try {
								notify();
							} catch (error) {
								harperLogger.warn?.('Post-commit notification failed', error);
							}
						}
					if (this.next) {
						completions.push(this.next.commit({ ...options, continuation: true }));
					}
					if (options?.flush) {
						const store = this.writes[0]?.store;
						if (store) completions.push(store.flushed);
					}
					let confirmation: Promise<void>;
					if (this.confirmationCount) {
						// if we want to wait for replication confirmation, we need to track the transaction times
						// and when replication notifications come in, we count the number of confirms until we reach the desired number
						const confirmReplication = registeredReplicationConfirmation();
						const databaseName = this.writes[0]?.store.rootStore.databaseName;
						if (confirmReplication && databaseName)
							confirmation = confirmReplicationAfterCommit(() => {
								const target = this.confirmationTarget(committedLogPosition);
								const position = this.confirmationPosition(committedLogPosition);
								if (position !== undefined)
									return confirmReplication(
										databaseName,
										position,
										this.confirmationCount,
										target?.residentPeerLists,
										!this.requestedConfirmationCount
									);
							});
					}
					// commit succeeded; clean up files for any writes whose commit-handler took an early-return,
					// or whose stored record a later write to the same key replaced without an audit entry
					// keeping its blobs reachable (checked against the final committed record, so a blob the
					// later write retained survives). Deferred until here so a retry that *would* have
					// referenced the blob can flip skipped/superseded back to false first.
					for (const write of this.writes) {
						if (
							unusedBlobs &&
							write?.savedBlobs &&
							(write.skipped || (write.superseded && !write.blobsAuditReferenced))
						)
							cleanupUnusedBlobs(
								write.savedBlobs,
								collectRetainedFileIds(write.store.getEntry(write.key)?.value),
								unusedBlobs
							);
					}
					endUnusedBlobCapture(unusedBlobs);
					// now reset transactions tracking; this transaction be reused and committed again
					this.clearWrites();
					this.timestamp = 0;
					while (this.next) this.detachNext();
					const completed =
						confirmation || writeConfirmationDefaultConfigured() || (this.root ?? this).confirmationCount
							? settleCommitCompletions(completions, confirmation)
							: Promise.all(completions);
					return completed.then(() => {
						return {
							txnTime,
						};
					});
				} else {
					// if the transaction failed, we need to retry. First record this as an increased risk of contention/retry
					// for future transactions
					if (db) {
						db.retryRisk = (db.retryRisk || 0) + MAX_OPTIMISTIC_SIZE / 2;
					}
					if (options) options.retries = retries + 1;
					else options = { retries: 1 };
					// A continuation: a poison that landed mid-commit must not abandon the retry ladder.
					return this.commit({ ...options, continuation: true, resumes: this }); // try again
				}
			});
		}
		const txnResolution: CommitResolution = {
			txnTime,
		};
		if (this.next) {
			// now run any other transactions
			const nextResolution = this.next?.commit({ ...options, continuation: true });
			if ((nextResolution as any)?.then)
				return (nextResolution as any)?.then((nextResolution) => ({
					txnTime,
					next: nextResolution,
				}));
			txnResolution.next = nextResolution as any;
		}
		return txnResolution;
	}

	private abortCommitFailure(error, next: DatabaseTransaction | undefined): never {
		try {
			if (error?.replicationUnconfirmed === true && (this.hasPendingWrites() || (this.root ?? this).writesRolledBack))
				error = withoutReplicationUnconfirmed(error);
		} catch {}
		if (!this.saveCommits && this.writes.some((write) => write)) (this.root ?? this).writesRolledBack = true;
		const nextWasAttached = Boolean(next && this.next === next);
		try {
			this.abort(true);
		} catch (abortError) {
			harperLogger.debug?.('aborting LMDB transaction after a failed commit', abortError);
		}
		// A detached pre-submit child has no other cleanup path. A submitted child owns an unknown native
		// outcome and will clean itself when its own commit promise settles.
		if (next && !nextWasAttached && !next.nativeCommitSubmitted) {
			try {
				next.abort(true);
			} catch (abortError) {
				harperLogger.debug?.('aborting a detached LMDB transaction after a failed commit', abortError);
			}
		}
		throw error;
	}
	/**
	 * The audit-log position (`localTime`) peers must acknowledge: the newest among the written keys. Any
	 * entry this commit did not store predates it — a write that lost to a newer entry, or an out-of-order
	 * patch that only appended audit — so the newest is this commit's own position whenever a write stored a
	 * record, and otherwise the entry that superseded its writes, as on RocksDB. A concurrent later write can
	 * only raise it. Writes that opt out (audit-only markers) and unaudited tables (no local time, nothing
	 * appended for peers to acknowledge) are not considered.
	 */
	private confirmationPosition(committedLogPosition?: number): number | undefined {
		let position: number | undefined;
		for (const write of this.writes) {
			if (!write || confirmsNothing(write, this.nodeLocalByStore)) continue;
			// A placed write may omit the primary row or leave its older value in place.
			// The captured audit position still covers that write and the rest of its batch.
			const localTime =
				write.saved && write.residencyId && committedLogPosition !== undefined
					? committedLogPosition
					: write.store.getEntry(write.key)?.localTime;
			if (localTime && !(position >= localTime)) position = localTime;
		}
		return position;
	}
	/**
	 * Force-release the retained read snapshot without touching staged writes. The base class's
	 * version acts on `this.transaction`; LMDB's snapshot lives on `this.readTxn`, so the monitor
	 * would otherwise have nothing that can reclaim a handle abort(true) retained.
	 */
	releaseReadTxn(): void {
		while (this.readTxn && this.readTxnsUsed > 0) this.doneReadTxn();
		this.completeDeferredContextRelease();
	}

	abort(retainReadTransaction = false, cascade = true): void {
		if (
			this.writes.length > 0 &&
			!this.saveCommits &&
			!this.nativeCommitSubmitted &&
			this.writes.some((write) => write)
		)
			(this.root ?? this).writesRolledBack = true;
		const next = cascade ? this.next : undefined;
		if (cascade && !retainReadTransaction) this.next = null;
		try {
			const hasOpenReadIterator =
				retainReadTransaction &&
				this.readTxn &&
				(this.readTxnsUsed > 1 || (this.baseReadRefConsumed && this.readTxnsUsed > 0));
			if (hasOpenReadIterator) {
				if (!this.baseReadRefConsumed) {
					this.doneReadTxn();
					this.baseReadRefConsumed = true;
				}
			} else {
				while (this.readTxn && this.readTxnsUsed > 0) this.doneReadTxn(); // release the read snapshot when we abort, we assume we don't need it
			}
			this.open = TRANSACTION_STATE.CLOSED;
			this.drainCompletions();
			// Any blobs that were pre-saved as part of these writes will never be referenced; schedule deletion
			// (retaining any fileId the current on-disk record still references — an aborted write may carry an
			// already-saved blob shared with the surviving record; see harper-pro#406).
			for (const write of this.writes) {
				if (write?.savedBlobs)
					cleanupUnusedBlobs(write.savedBlobs, collectRetainedFileIds(write.store.getEntry(write.key)?.value));
			}
		} finally {
			try {
				this.open = TRANSACTION_STATE.CLOSED;
				this.postCommitNotifications = undefined;
				this.endScopeOwnership();
				this.clearWrites();
				this.releaseContext(!this.timedOut && !this.disconnected);
				if (!this.root) this.releaseRequestAbortListener();
			} finally {
				// Same guard as DatabaseTransaction.abort(): a child whose native commit is outstanding owns
				// its own cleanup, and clearing its writes here would unlink blobs that commit still references.
				if (next && !(next.nativeCommitSubmitted && next.commitsInFlight)) {
					try {
						next.abort(retainReadTransaction);
					} catch (error) {
						harperLogger.debug?.('cleaning up a chained LMDB transaction during abort', error);
					}
				}
			}
		}
	}
	save(..._args: any[]): any {
		// noop for LMDB
	}
}

export class ImmediateTransaction extends LMDBTransaction {
	saveCommits = true;
	constructor(db: RootDatabaseKind) {
		super();
		this.db = db;
	}
	save(..._args: any[]): any {
		this.admitRequestWrite(); // a deferred save reaches here without passing through addWrite()
		return this.commit();
	}
	// @ts-expect-error accessor overriding property
	get timestamp() {
		return this._timestamp || (this._timestamp = getNextMonotonicTime());
	}
	set timestamp(value: number) {
		this._timestamp = value;
	}
	getReadTxn() {
		return; // no transaction means read latest
	}
}

let txnExpiration = 30000;
let timer;

function startMonitoringTxns() {
	timer = setInterval(function () {
		const checkedCommitPhaseChains = new Set<DatabaseTransaction>();
		for (const txn of trackedTxns) {
			const commitChainHead = txn.commitChainHead ?? txn;
			if (txn.timeout <= 0) {
				const url = (txn.getContext() as any)?.url;
				if (deferForCommitInFlight(txn, url, txnExpiration)) continue;
				if (
					txn.open === TRANSACTION_STATE.CLOSED &&
					!txn.commitAttemptDoomedByPoison() &&
					shouldSpareCommitPhase(txn, checkedCommitPhaseChains)
				) {
					harperLogger.warn?.(
						`Transaction has been in its commit phase past the open-transaction limit, waiting on pre-commit work; letting it complete, from table: ${
							(txn.db as any)?.name + (url ? ' path: ' + url : '')
						}`
					);
					txn.timeout = Math.max(txnExpiration, txn.timeoutBudget ?? 0);
					continue;
				}
				if (txn.open === TRANSACTION_STATE.CLOSED) {
					// Only reachable through abort(true), which retained the snapshot for read iterators
					// that own it. Nothing else here can reclaim it: the branches below would re-enter
					// commit() on a poisoned transaction every tick, throw on its own poison check, and
					// re-arm the timer — pinning an LMDB read snapshot, which blocks free-page reuse and
					// grows the data file, for the life of the process. Close the owning iterators first so
					// the reference comes back through doneReadTxn(), and force the release if it does not.
					const closedIterators = txn.closeOwnedReadIterators();
					if (closedIterators > 0 || txn.readTxn)
						harperLogger.warn?.(
							`Read iterators held a closed transaction's snapshot past the open-transaction limit; ${
								txn.readTxn ? 'releasing it' : `closed ${closedIterators} abandoned iterator(s)`
							}, from table: ${(txn.db as any)?.name + (url ? ' path: ' + url : '')}`
						);
					if (txn.readTxn) txn.releaseReadTxn();
					trackedTxns.delete(txn);
					continue;
				}
				if (shouldSpareCommitPhase(txn, checkedCommitPhaseChains)) {
					// see DatabaseTransaction's monitor (issue #2062)
					harperLogger.warn?.(
						`Transaction has been in its commit phase past the open-transaction limit, waiting on pre-commit work (e.g. a large blob write); letting it complete, from table: ${
							(txn.db as any)?.name + (url ? ' path: ' + url : '')
						}`,
						...(txn.startedFrom ? [`was started from ${txn.startedFrom.resourceName}.${txn.startedFrom.method}`] : [])
					);
					txn.timeout = Math.max(txnExpiration, txn.timeoutBudget ?? 0);
				} else if (txn.hasPendingWrites() && !txn.sourceApply && !txn.isReplay) {
					// Abort and surface an error rather than force-committing a partial write set: silently
					// committing on the application's behalf breaks atomicity and can leave orphaned
					// secondary-index entries that only a full index rebuild repairs (issue #1407). The app
					// owns long-running work (split into smaller transactions); core owns consistency.
					// Canonical-source applies (replication peer / external caching source) and crash-recovery
					// replay are excluded: they have no resubscribe/resume path, so aborting a write would drop
					// it while the resume cursor advances past it — a permanent divergence (harper-pro#348). For
					// those, keep the prior force-commit behavior below.
					harperLogger.error(
						`Transaction was open too long and has been aborted after exceeding the open-transaction limit, ` +
							describeCommitIdentity(txn.db, txn.startedFrom, txn.transaction) +
							(url ? ` path: ${url}` : '')
					);
					try {
						commitChainHead.abortDueToTimeout();
					} catch (error) {
						harperLogger.debug?.(`Error aborting timed out transaction: ${error.message}`);
					}
				} else {
					// Read-only long transaction (no atomicity/index risk — e.g. a large scan or export), or a
					// canonical-source apply/replay that must never drop a write: preserve the prior behavior of
					// committing to close out the snapshot without poisoning the transaction.
					txn.commitForMonitor();
					txn.timeout = Math.max(txnExpiration, txn.timeoutBudget ?? 0);
				}
			} else {
				txn.timeout -= txnExpiration;
			}
		}
	}, txnExpiration).unref();
}

startMonitoringTxns();

export function setTxnExpiration(ms) {
	clearInterval(timer);
	txnExpiration = ms;
	startMonitoringTxns();
	return trackedTxns;
}
