# Record locks — Design notes

`table.lock()`: the local (Phase 0) primitive and the cluster (Phase 1) ownership design built on it.

**Read this when:** touching `recordLock.ts`, `recordLockCoordinator.ts`, `DatabaseTransaction` lock handling, or anything user-facing about `lock()`.

Index of every design note: [DESIGN.md](../DESIGN.md).

---

## Record locks: the native key lock is the sole authority (`Table`/`DatabaseTransaction`/`recordLock`)

`table.lock(id, options?, context?)` (harper#483, Phase 0: one node, every worker thread) gives a caller exclusive
write access to one record. The sole authority is the rocksdb-js process-wide key lock — a shared in-memory
map keyed by `[Symbol.for('record-lock'), tableId, id]`. No lock record or audit entry is written for
`lock()` or `unlock()`. A lock admitted above the local clock within `storage.maxLockClockSkew` may
persist an issuance ceiling so a restart cannot reuse a key. Admission farther ahead fails with
`LockUnavailableError`; the record remains unavailable until wall time catches up, so repair the source
peer's clock or wait. The record's version and stored bytes are
unchanged when a lock is acquired or released; only the native key is locked in memory. This design
eliminates durable lock state from the on-disk format: durable LOCK/UNLOCK writes would produce version
bumps that peers interpret as out-of-order duplicates and discard.

**Phase 0 contract.** `lock()` is mutually exclusive only with other `lock()` calls on the same key.
Plain writes (`put`, `patch`, `delete`, `create`, `invalidate`, `relocate`) are never gated, parked,
or restaged — they proceed immediately at real wall-clock time. A holder write starts at the lock
acquisition time, so a later plain write wins under LWW unless the holder first wrote through an
unpinned mixed explicit transaction. That transaction's later timestamp becomes the handle's floor
so the holder cannot lose its own subsequent writes; ordering against plain writes between acquisition
and that transaction timestamp is best-effort. Use `lock()` when the caller needs to read-then-
conditionally-write without another holder interleaving, not to serialize arbitrary writers.

Admission above a caller-supplied transaction timestamp can raise that timestamp to the admitted
version. When the version is within `storage.maxLockClockSkew`, the local issuance clock can also move
ahead of wall time, affecting unrelated local writes until the clock catches up.

If persisting the issuance ceiling for a holder-write stamp fails, that save rejects and its unsaved
operation is detached from the transaction. The caller must unlock and acquire a fresh lock before
retrying the change; the refused operation cannot be reused through the same record instance. All unsaved writes on that handle in the refusing transaction are void when refusal is observed; already saved writes retain their replay state. Unsaved writes in another transaction still fail at that transaction's own commit. Re-entering lock() without unlocking does not recover the handle; unlock first, then acquire a fresh lock.

Consequences that shape the code:

- **`store.tryLock(lockKey, onUnlocked)` is the acquisition primitive.** It returns `true` immediately
  if the key is free, or queues `onUnlocked` and returns `false`. `store.unlock(lockKey)` is ownerless —
  any caller can release — and fires all queued callbacks. Because `unlock` is ownerless, the handle's
  `released` flag (set atomically with `store.unlock` in the same thread as the lease timer) is what
  prevents a stale holder from clearing a new holder's lock: once `released` is set, `release()` is a
  no-op. The key is `lockAttemptKey(tableId, id)` = `[LOCK_KEY_PREFIX, tableId, ...id]`, distinct from
  `getFromSource`'s bare-id single-flight lock.
- **`RecordLockHandle`** (`recordLock.ts`) carries `store`, `key`, `keyId`, `acquiredAt`, `expiresAt`,
  `hold`, `released`, and `expired`. `release()` sets `released` and clears the lease timer; a lease
  timer sets `expired = true` and `released = true` on fire. When no native commit is holding the
  handle, both immediately call `store.unlock(key)` and emit `onRelease` (and `release()` returns `true`).
  While a submitted native `RocksTransaction` is in flight (`retainForCommit(holdDeadlineMono)` called at
  first native submission in `DatabaseTransaction.performCommit()`), `store.unlock(key)` and `onRelease`
  are deferred (and `release()` returns `false`) until `releaseCommitHold()` releases the last commit
  hold — at local commit landing (immediately before `releaseRecordLocks()`), in `commitOutcome`'s
  rejection handler on any unlogged give-up, or at the commit-conflict budget boundary via
  `noteOverdueLoggedCommit` or the handle's own hold-deadline timer when a native commit never settles
  (harper#3236) — so a logged commit that retries past its lease cannot be overtaken by a same-node
  contender or emit an early `LOCK_RELEASE` while within its conflict budget. `isExpired()` flips
  immediately when the timer fires or `revokeLease()`/`release()` runs (while `isLeaseExpired()` reflects
  only lease expiry or `revokeLease()`, not `release()`), so any new write staged through an expired or
  released handle (and any unlogged conflict retry) throws 409 in `DatabaseTransaction.save()` or
  `performCommit()` — from `lockNotHeldError()`, which names the actual cause, since an expired lease and
  a handle already released (by `unlock()` or by the commit) send a caller after different bugs.
  `acquireRecordKey` loops `tryLock` → await wake → retry until acquired or `waitMs` elapsed (then 423).
  The contender wait timer uses `.unref()` so it does not prevent process exit.
- **Re-entrancy is per-transaction.** `DatabaseTransaction.recordLocks` is a lazily allocated
  `Map<store, Map<keyId, handle>>` (O(1) lookup). `registerRecordLock`, `recordLockFor`, and
  `unregisterRecordLock` manage it. `lock()` consults it before calling `tryLock`; a re-entrant call
  returns the existing live handle. A handle expired by its lease timer is pruned on next re-lock lookup
  so a stale holder's write gets 409.
- **A handle leaves the registry only when it is deliberately released** (harper#4053): `unlock()`; a
  re-lock of its key, which prunes a lapsed one (`recordLockFor`); or, for a scoped handle in an explicit
  transaction, the commit or abort that releases it (a scoped lock covers one commit, a mid-scope
  `txn.commit()` included). A lapse never removes it, and no commit removes a hold or any handle of a
  self-committing context: `ImmediateTransaction.releaseRecordLocks()` does nothing. Until then a lapsed or
  released handle keeps refusing writes to its key through every instance on the context
  (`#bindWriteLock` binds it, `DatabaseTransaction.save()` refuses it); pruning it at an unrelated write's
  commit let a stale write through another instance land after another worker took the key. `unlock()`
  removes even an already released handle, unless its transaction already completed and took the registry
  with it. The cost is accepted: a context that relies on leases and never unlocks keeps one entry per key
  it locked, and its writes pay the lock bookkeeping a live hold already costs. Covered by
  `recordLockLapsedHandleFence.test.js`.
- **The registry outlives the link that holds it.** Hold handles, and an `ImmediateTransaction`'s live
  scoped ones, survive the commit that drops their link from the chain — `txnForContext`'s unlink of a
  spent self-committing link (#2323) and `completeMidScopeCommit`'s cut of the chain. Each drop hands the
  link's `recordLocks` to the chain root (keyed by database path) and the next link
  `txnForContext` creates for that database adopts them (`adoptDetachedRecordLocks`), so every lookup
  through `txnForContext` — re-entrant `lock()`, `unlock()`, `#bindWriteLock`'s holder stamp and the
  expired-lease 409 — still finds the handle (harper#3872). Every removal of a link other than abort's goes
  through `detachNext` (the spent-link loop, `completeMidScopeCommit`, `LMDBTransaction.commit`), which also
  marks the link `leftChain`; parking and adoption merge registries, the later registration winning a key
  both hold. The closed link itself is never reused, so
  #2323 stays fixed. A `lock()` whose wait outlives its link (a self-committing link's commit, or a mid-scope
  `txn.commit()`) does everything after the wait on the link that replaced it: the pending-write check below,
  registration, the clock pin, the read-snapshot refresh, and a coalesced follower's lookup. Whether the scope
  ended is read from the chain root (`lockScopeEnded`), since a dropped explicit link is CLOSED while the scope
  lives on. `abort()` still drops the chain without handing anything over: it releases scoped handles
  link by link after the cut. Covered by `recordLockChainedImmediateLinks.test.js`,
  `recordLockChainedMidScopeCommit.test.js`, `recordLockLeftChainLockLink.test.js` and
  `recordLockRegistryHandover.test.js`.
- **A scope has ended only when it really ends** (harper#4080). From `commit()`'s entry until it settles, a
  mid-scope commit runs pre-commit work with the root still OPEN, then reads CLOSED through the native commit,
  the cascade into chained links and the rotation that reopens it. It is not the end of the scope, but a scoped
  `lock()` must not register into it either: the commit would release a handle it never covered, or commit the
  lock's placeholder before the caller wrote, and the link is about to be cut. So an explicit-scope `lock()`
  that meets its root's own commit in flight (`scopeCommitsInFlight`: a `commit()` call, not a closed
  transaction's write committing by itself) — at entry, on another instance's re-entry into a scoped lock, or
  after its native wait, its cluster round, a coalesced join or a retry — gives the key and any cluster grant
  back (`retryAfterScopeCommit`), waits on `whenCommitSettles` (drained by `endCommitAttempt` after rotation)
  and retries with its remaining budget; the root still CLOSED after that means the scope ended, and the waiter
  gets 500. Two CLOSED roots whose scope still runs answer 409 instead, without admitting the lock
  (`lockScopeClosure`, harper#4081): one a mid-scope commit left CLOSED because a read iterator still held its
  native handle (`closedForReadIterators`), whose later writes each commit on their own and so would release the
  lock at its first write; and, for a `lock()` from a pre-commit hook in the cascade, one whose own commit already
  landed and released its locks, so nothing would release a handle registered there. Holding the key while waiting would deadlock a pre-commit hook's own `lock()` on it. A hold waits
  only once the root reads CLOSED: it survives the commit and stages nothing until saved, so in pre-commit work
  it is admitted as before. A re-entry onto a scoped handle while any scope commit is in flight, the final one
  included, is refused with a 409 instead (`relockRefused`): from the instance holding it, and an upgrade of it
  to a hold through any instance, even from the commit's own hook (harper#4081, harper#4122). The commit releases
  the handle, and an upgrade would detach the staged write it may be committing; the caller awaits the commit and
  locks again through `Table.lock()`, its own handle being released. The commit's own hook may still re-enter
  without upgrading. Two more exceptions keep the earlier outcome. The
  scope's final commit (`scopeEnding`) is not waited out. A `lock()` made by the scope's own pre-commit hook
  (`operation.before`, a source write-through) while that hook runs belongs to the commit, which awaits it:
  `runCommitHook` marks the invocation in an `AsyncLocalStorage` (`currentCommitHook`) until the hook settles;
  only that follows the hook's awaits, which the two calls the marker identifies come after. So does one from a
  hook nested under it, run by a commit the hook started on another transaction (`isOwnCommitHook` walks the
  marker's `parent` chain through unsettled invocations to one of the scope's root): the commit awaits the outer
  hook, which awaits the writes it makes. Work a settled hook left running is awaited by neither, so it waits.
  The cache-fill blob save runs no user code, so it is a `beforeIntermediate` and is not wrapped (harper#4085).
  Outside `transaction()` the marker also names the committing link: an unlocked write made within that hook
  on that link, directly or through a commit the hook started on another link (the marker's `parent` chain), is
  staged into the commit and resolves without awaiting it, where any other unlocked write joining the parked
  commit awaits it. Sibling-database links share the root but commit on their own, so the link, not the root,
  decides. The marker also names the hook's write: a holder write follows "One commit in flight per lock" below.
  A chained link's hook runs after the head committed, so its `lock()` of a head-database record gets the 409
  above. On the scope's final commit the head releases the context first, so after the hook's first await its
  `lock()` resolves a fresh self-committing link that would outlive the commit; `lockScopeClosure` recognizes the
  hook's root by that context and refuses it with a 409 as well (harper#4122). A commit that awaits a `lock()` started
  outside its hook still waits until that `lock()` gives up.
- **Release.** Every handle — scoped or hold — is registered in `link.recordLocks` and kept on the
  locked instance as `#lockHandle`; every commit or abort calls `releaseRecordLocks()`, which calls
  `handle.release()` on each non-hold handle, so a `{ hold: true }` handle outlives the transaction.
  `unlock()` calls `handle.release()` directly (synchronous; returns false if already released, or
  while a commit hold defers the native unlock until the in-flight commit settles).
  `unlock()` also accepts scoped handles: it calls `release()` early and unregisters the handle so the transaction commit does
  not release it again. After any `unlock()` call `#lockWritable` is cleared so writes through the
  instance are no longer accepted. In an explicit transaction with no staged writes and no open
  iterators (`readTxnsUsed <= 1`), a scoped `lock()` releases the read snapshot and sets `snapshotFree`
  so the scope reads what it locked.
- **Staging model: scoped stages like `update()`; hold stays deferred.** `#reloadLocked` eagerly
  calls `_writeUpdate(id, this.#changes, false)` for a fresh scoped acquisition, exactly as the
  instance `update()` does, so a `TransactionWrite` exists on the transaction immediately and `save()`
  is the ordinary `#savingOperation` path — there is no `#lockWritable` auto-restaging branch for
  scoped. A second write on the same locked instance (after an earlier `save()` on it has already run)
  needs its own `update()` call to create a fresh `TransactionWrite`, the same as any other resource.
  Hold keeps the deferred model: `save()`'s `#lockWritable` branch (now gated on `this.#lockHandle.hold`)
  calls `_writeUpdate` lazily at `save()` time, because the acquiring transaction may already have
  committed before the holder ever writes. The expired/released-handle 409 lives in the write path —
  `DatabaseTransaction.save()`'s guard on `operation.lockHandle`, plus the hold branch's own liveness
  check in `Table.save()` — not duplicated for scoped, since its eagerly-staged write already carries
  `lockHandle` into the same guard.
- **A write on a locked key carries the lock, whichever instance staged it.** `DatabaseTransaction`
  applies lock rules (holder stamps, hold floor or 409, lease-expiry 409, `refuseLockWrites`,
  `hasUnlockedWrite`) by `write.lockHandle` alone. `#bindWriteLock` covers all five keyed staging sites
  (`_writeUpdate`, `_writeDelete`, `_writeInvalidate`, `_writeRelocate`, `_writePublish`) using the instance
  handle or `recordLocks` for static verbs and other instances on the same context.
  Binding happens at staging (and again after `_writeUpdate`'s async model hooks), reading the registry
  without `recordLockFor`'s pruning: a lapsed lease still refuses the write, at save time it would have
  been pruned away. A handle that lapsed while bound stays bound across the hooks even if a re-lock
  replaced it; only one released by `unlock()` lets the write rebind or revert. All bound publishes
  (own-handle or registry), deletes, invalidations and registry-bound writes are `lockJoined`: caller writes
  rather than the scoped lock's placeholder, so a scoped → hold upgrade keeps them and `unlock()` turns them back
  into ordinary unlocked writes rather than dropping them (a delete staged behind the placeholder was dropped
  with it, harper#3902). Covered by `recordLockStaticVerbs.test.js` and `recordLockScopedDelete.test.js`.
- **Lock first, then write (harper#3896).** A fresh `lock()` on a key this transaction has a pending write to
  is refused with 409 (`hasPendingWriteTo`: owned, not dropped, and unsaved or saved into a transaction that
  has not committed; an `ImmediateTransaction`'s saved write was submitted on its own). Such a write was
  computed without the lock's exclusion, so it must not commit as a holder write. Re-entrant `lock()` and
  scoped → hold upgrades are not refused. It is
  checked at entry, before any wait, and again on the link that will own the handle once the key is
  acquired, before admission (a write staged during the wait). The locked instance's own write can still be
  in its model hooks, outside `writesByKey`, so a fresh acquisition also refuses one `#stagedWrite()`
  shows (`#hasStagedWriteFor`), before `#reloadLocked` would discard the changes it reads. "Pending" means
  staged: a write still in its hooks or record load when the lock registers stages under the lock. An
  instance joining a lock already in the registry keeps its changes only if its staged write is bound to
  that lock. `unlock()` keeps a joined write as the instance's saving operation and clears a dropped one;
  changes it abandons, and those a `lock()` reloads over, are discarded with their write generation
  closed (`#discardChanges`), so nested tracked objects in them 409. Covered by
  `recordLockPendingWrite.test.js`.
- **Read-your-writes in `#reloadLocked`.** Freshness always starts from the committed entry
  (`primaryStore.getEntry(id)`, snapshot-free) so a hold lock sees concurrent committed writes rather
  than a stale snapshot. A write made under the lock earlier in the _same_ explicit transaction (seen by a
  re-entrant `lock()`) has not reached that committed entry yet, so `#reloadLocked` looks up the tail `TransactionWrite` for the key
  (`link.writesByKey`) and, if it (or an ancestor found via `priorStagedWrite`) has a `stagedEntry`,
  takes the record from there — the same basis a chained write picks up (harper#1968): the record
  comes from the prior staged write, the rest of the entry (version, audit chain, blob metadata) stays
  the pre-transaction one.
- **Scoped lock in an explicit `transaction()` scope.** After acquisition, when no writes have been
  staged yet (`link.writes.length === 0`), the transaction clock is pinned to `acquiredAt` so the
  holder write wins over any pre-lock concurrent write. When writes to other records are already staged,
  the clock is left alone; if that fixed clock sits below the version floor `lock()` admitted, saving a
  write under the lock is refused with a 409 ([harper#2712](https://github.com/HarperFast/harper/issues/2712)). In an `ImmediateTransaction` context (no explicit
  scope), a scoped lock's writes go through the same `update()`-style staging as above; each explicit
  `update()`+`save()` cycle is stamped with `holderVersionCandidate()` independently. A scoped lock acquired
  outside any explicit `transaction()` scope persists until `unlock()` or the lease expires
  (ImmediateTransaction's `releaseRecordLocks()` is a no-op for record locks).
- **Scoped → hold upgrade.** Calling `lock(id, { hold: true })` while the same transaction already
  holds a scoped lock on the same key upgrades it via `handle.upgradeToHold(lease)`, which flips the
  existing handle object to hold mode in place (new lease timer, `nextHolderVersion()` primed) rather
  than retiring it and minting a new one — every instance already referencing the handle (same or a
  different resource instance sharing the key) stays valid; retiring and replacing would invalidate
  those other references (their `save()` would then throw 409 against a released handle). The upgrade
  also detaches the scoped phase's eagerly-staged `TransactionWrite` (see the staging-model bullet
  above) via `detachScopedUpgradeWrite`: hold staging is deferred and explicit-save-only, so a dangling
  scoped write left in place would otherwise auto-commit at the transaction's sweep and clobber
  whatever the hold write lands. The detached write is marked `.dropped` so a later explicit `save()`
  on the instance that owns it falls through to the hold branch instead of resolving a dead reference.
  The upgrade is gated on `!scoped.hold`; if the existing handle is already a hold the call is
  re-entrant and returns the existing handle.
- **Concurrent `lock()` calls for one key in one scope coalesce.** `Promise.all([T.lock(id), T.lock(id)])`
  would otherwise have both calls reach `tryLock` before either registers, so the second parks against
  the first. The first registers its in-flight acquisition (`registerPendingLock`) on the chain root, which
  outlives every link, so a call made after the first one's link left the chain still finds it
  (harper#3913); it unregisters by identity on success and failure, so neither a later leader's entry is
  removed nor a rejected one left for followers to rejoin. The second becomes a
  follower that races that promise against its OWN timeout, then either takes the re-entrant path or
  retries with whatever budget it has left. A follower that lands after its enclosing transaction has
  closed must NOT retry: `lock()` re-resolves the context, which no longer points at that link, so the
  handle it acquired would be registered on a fresh transaction that no commit or abort ever releases —
  a leaked key lock until the lease expires. It throws 500 instead, matching the leader's own
  post-acquisition guard.
- **The static entry point resolves the passed context before the ambient one.**
  `Table.lock(id, options?, context?)` takes the same trailing context as the other static verbs,
  normalized by `contextArgument()` exactly as `transactional()` does (a bare `DatabaseTransaction`
  becomes the context slot holding it). Honoring it is load-bearing, not cosmetic: a caller with no
  ambient context — a background job, a timer, a subscription callback — would otherwise land on a
  bare `{}` whose ImmediateTransaction releases no record locks, so the native key would stay locked
  for the whole lease and every other `lock()` on that record would fail 423 until it expired.
- **Timed-out waiter callback residue (rocksdb-js follow-up).** When `acquireRecordKey` times out and
  throws 423, the `onUnlocked` callback registered via `tryLock(key, onUnlocked)` stays live in the
  native map until the current holder eventually releases the key. rocksdb-js has no `deregisterCallback`
  API, so there is no way to cancel it today. The leaked callback is harmless — it fires once, calls
  `wakeResolve?.()` on an already-settled promise (no-op), and is then freed — but it is a small
  unnecessary allocation per timed-out waiter. Track as a follow-up: rocksdb-js should expose a
  cancelable wait-registration API so `acquireRecordKey` can deregister on timeout.
- **Crash / thread death.** A process crash releases all key locks (process-wide in-memory). A worker
  thread termination releases its locks: rocksdb-js's `~DBHandle()` destructor calls
  `lockReleaseByOwner(this)` on env teardown, releasing every key the terminated thread's handle held.
  The lease timer is a soft bound in case the holder's event loop is blocked.
- **Not supported on LMDB.** `lock()` throws 501.
- **`lock()` is an in-process verb only.** `Table.lock` is a `static async` method on the table class,
  not a `transactional()` verb on `Resource`, and no protocol reaches it: REST answers 501,
  `KNOWN_METHODS` does not include it,
  and neither OpenAPI nor MCP enumerate it. Exposing lock/unlock over a protocol is a Phase 1 decision.
  REST conditional writes do take a default-scope hold lock internally, after authorization, when
  `rest.preconditionLocks` is on, unless the table is replicated and its transport declares cluster record locks `disabled`; see [HTTP request preconditions](../server/DESIGN.md#http-request-preconditions-restts-tablets).
  Acquisition itself has no authorization hook — lock() is not protocol-dispatched, so no
  allowUpdate/allowCreate check runs when a caller acquires a lock.
- **`lock()` and `allowUpdate`:** writes through a held lock bypass per-table
  `allowUpdate`/`allowCreate`/`allowDelete` hooks by the same trust model as any in-process `Table.update(id)` + set/save sequence.

Not in Phase 0, by design: replication of lock transitions, distributed grant, lease renewal,
subscription events for lock/unlock, and lock() on LMDB. Phase 1 adds the distributed grant — see
"Phase 1: cluster-wide `lock()` over amortized per-record ownership" below. Lease renewal, subscription
events for lock/unlock, and lock() on LMDB remain out of scope.

**Acquisition timestamp and mixed transactions.** In an `ImmediateTransaction` context (no explicit
`transaction()` scope) every save — hold or scoped — is stamped by `handle.holderVersionCandidate()`, and
the handle's version floor advances only once that write commits (`noteCommittedLockVersions()` →
`noteHolderVersion()`) or a scoped → hold upgrade primes it (`upgradeToHold`), so sequential saves each get a distinct, monotonically-increasing version.
That stamp lives on the write
(`TransactionWrite.lockStamp`) and is
never assigned to the link clock: pinning `link.timestamp` would stamp every OTHER write staged on the
same context before the commit resets it — a concurrent write in the caller's own `Promise.all`, an
off-key write through the locked instance, the next operation in a retry or replay save loop — with
the lock's acquisition time, which LWW then silently drops against a newer record version. In an
explicit OPEN transaction, when the hold is the first write (no prior staged writes), the transaction
clock is pinned to `handle.acquiredAt`; subsequent saves reuse that pinned clock. When non-hold writes
to other records were staged before the lock was acquired, the clock is left alone (and a lock write
whose admitted version floor exceeds that fixed clock is refused with a 409). Either way an accepted holder write commits at the transaction's version:
`save()` stamps from the handle only a save that commits on its own handle (`saveCommits`, or
`concurrentClosedWrite` — a write that reaches the transaction after it closed), so the conflict-retry
and open-iterator-replay re-saves that `performCommit()` runs after closing the transaction keep each
write's first-save version ([harper#3487](https://github.com/HarperFast/harper/issues/3487); pinned by
`recordLock.test.js`). After a lock-backed record change commits, its transaction timestamp
advances `handle.noteHolderVersion()`, so a surviving hold's later saves advance past that version
rather than going backwards and being dropped by LWW. A skipped or rolled-back change never advances
the floor. Consequently, a mixed transaction can
make later holder writes outrank a plain write whose timestamp falls between `acquiredAt` and the mixed
transaction timestamp. A caller-supplied future `context.timestamp` likewise remains the handle's floor
for the life of the lease; clamping it would put the next holder write behind the handle's own committed
version and recreate the silent-drop bug.

**Stamping above the admitted state (harper#2540).** Every fresh admission — after the cluster round's
freshness wait, with the record read once under the lock and that same entry reloaded — raises the
handle's floor one ulp (`timestampAbove`) above the stored version, a tombstone's included, and above
the highest predecessor `lockRelease` / `lockBarrier` log position the round waited for
(`admissionFloor`; the coordinator caches that maximum per delegation as `dependencyFloor`). A bound no
valid timestamp exceeds fails the admission with a 409 and gives the key back. A valid floor beyond
`storage.maxLockClockSkew` fails with `LockUnavailableError` (503) before the holder write is staged
or a local issuance ceiling is reserved.

A floor above the handle's `acquiredAt` is not used as is (`admissionStamp`): every holder admitted on
state one transaction left would share it as their record version, so separate writes on one record
could read as a re-delivery — a shared counter loses an increment. Each write's log key is reserved
separately at save. A floor the clock has already passed takes the
clock's next key. A floor ahead of the clock within `storage.maxLockClockSkew` (default 5 s; a malformed
value falls back to it with a warning) is claimed as a unique local key
(`claimLocalKey`), which raises rocksdb-js's process-wide clock, so every later local key on this node,
locked or not, is above it: the node's log clock never runs behind state it admitted a lock on. A floor the
clock has already passed lifts nothing and is admitted whatever the cap; one ahead of it is held to the cap
measured from wall time, not from the clock an earlier claim lifted, so successive claims cannot compound
past it. Past the cap, or under a cap of `0`, a floor still ahead of the clock fails admission with
`LockUnavailableError` before a holder write is staged or an issuance ceiling is reserved. Both a far-future replicated
version and a local write stamped with a future `context.timestamp` can therefore leave the record unavailable until wall time catches up (callers that stamp future versions on records they also `lock()` must keep the lead within `storage.maxLockClockSkew`). Rewriting or deleting
at normal clock time does not resolve it because those writes still lose LWW; repair the source
peer's clock, rewrite at or above that version, or wait. A claim
persists its ceiling, flushed, before it raises the clock, and every later key at least a millisecond ahead
of the wall clock is covered the same way before use, including when another worker or another
database's claim raised the clock. Coverage reserves one second of headroom; restart seeds above that whole
reserve, so it can add up to a second of clock lead while preventing key reuse. The initial recovery ceiling is shared in the floor's buffer; later workers opening the live database do not consume unused headroom (resources/DESIGN.md "Origin-closed timestamp floor"). A
handle's `acquiredAt` and a cluster round's `tsR` come from `freshLocalKey`, which covers a key minted
ahead of the wall clock as a reservation does. Re-entry and
coalesced followers do not perform a new admission. A scoped → hold upgrade primes its next version
before changing modes and can claim a deferred floor.

The floor reaches the write through the existing stamps. An explicit transaction's clock takes it — at
admission or when a surviving hold saves in a later or mid-scope-rotated explicit transaction — while
nothing else would move with it (no log key reserved yet and no unlocked write staged first via
`hasUnlockedWrite`); a lock save whose floor exceeds a fixed transaction clock is refused with a 409. An
`ImmediateTransaction` uses the handle's per-write stamp and reserves its log key separately. A deferred
write takes its stamp at its own save. A holder write saved while the same context's previous commit
is still in flight (awaiting a streamed blob) would join that commit's handle, whose log key is already
reserved; it is staged on its own native transaction instead ("One commit in flight per lock" below), so a
reserved key never moves and no holder version exceeds its log key (harper#3238). This is a local admission policy, not a
replica version clamp: applied writes preserve an explicit record version even when it exceeds the origin log
key. A hold steps one ulp past its last version,
which keeps advancing above 2^42 ms, where a fixed 0.000488 ms step no longer changes a double; a step
ahead of the clock within the cap is claimed, since one ulp above the clock's last key is its next one.
Keys minted while the clock runs ahead of the wall clock are one ulp apart, so a step the clock has passed
that is at or below one ulp above the database's covered ceiling or last raise (`localIssuedAheadThrough`)
is also claimed, even after clock catch-up, so it cannot repeat a key issued during the lead. A lead under a millisecond is not
covered, like a burst of keys minted within one ulp of each other on the wall clock. Such a claim can advance a hold save beyond a later plain
write rather than retain acquisition order; plain writes remain ungated. The Phase 0 ordering tradeoff
is tracked in harper#3246.

**One commit in flight per lock.** A record-lock handle has at most one self-committing commit in flight,
and a holder write never joins a native commit already in flight. A self-committing holder write (outside
`transaction()`, or a late write reaching a `transaction()` after it closed) issued while its handle has a commit
in flight — another such write not yet settled (`handle.selfCommits`), or a native commit carrying the handle's
writes (`hasCommitHold()`, between `retainTransactionLockHolds` and its release) — is refused with a 409
(`saveHolderSelfCommit`). An explicit transaction staging a holder write, or first saving a deferred one in its
commit sweep, while that handle has a commit in flight is refused the same way, but thrown, so it fails the
scope. A self-committing refusal is a rejected promise, so a caller aggregating it with the earlier
write still observes that write. Eager refused writes, including array PUT elements without a retry instance, detach; deferred ones keep their chain position and open
generation (`saveHolderSelfCommit`, `#restoreRefusedWrite`). The next awaited `save()` retries the same operation,
attaching it to the current link if its old owner has finished. Refusal does not poison the hold. Inside
`transaction()` a refused write is discarded with its 409, since staging it again in the commit that ran the hook
would land the write the 409 refused; the caller catches it and writes again (through a fresh `update()` on a
scoped lock, as after any `save()`).
Both counters move synchronously when a commit settles, before the awaiting caller resumes, so awaited
sequential writes are never refused. Each holder write therefore stamps above the committed floor: overlapping
holder writes can neither share a version (harper#4098) nor land out of order. An admitted holder
write on an OPEN `ImmediateTransaction` whose commit is in flight (a blob still streaming, an async `before`
hook) is staged on a fresh native transaction flagged `immediateCommit` (`isolatedCommit`), so it neither joins
that commit's reserved log key nor waits for it. A holder write whose active ancestor commit hook belongs to a
write of the same handle (a source's `before` hook writing the record its own commit is writing) is refused
with a 409, as a rejected promise the hook can catch, in an explicit transaction as well: the outer write read
its base before the hook ran (harper#4109). Inside `transaction()`, a deferred write the hook leaves for the commit sweep is staged after
the outer write and reloads its base there; the sweep saves it before the commit takes its holds and with no
self-commit in flight, so it is not refused. Waiting instead was rejected: a queued save stages after the instance's mutable changes have
moved on, so it would need coalesced saves, a turn deadline and queue-aware `unlock()`, for overlap no caller
uses. `unlock()` needs nothing new: nothing is queued, and an admitted write's commit hold defers the native
unlock as before.

**A hook's synchronous part has not seen its write apply (harper#4112).** `save()` marks a write saved, runs its
`before` hook, then applies it. While a hook's synchronous part runs (`syncCommitHooks`), a save of the same record
would apply first and be overwritten, so it is refused with a 409, locked or not and on any link (only the hook
can be saving then; a rejected promise at top level), and changing a lock-writable instance whose own write runs the hook is refused (`update()` and
`[ASSERT_TRACKED_WRITABLE]`, which every setter passes, find it as the write's `stagedBy`). That write either stores the instance's changes
object — a patch, or a full `update(record, true)`, which makes the record those changes — so a refused save of them would land with it, or
stores a record passed to it and clears those changes as it commits, dropping the change unreported. After the hook's first await the outer write has applied: an unlocked same-record write chains after it,
and a holder write is refused as above. On a self-committing link, `update()` through the lock whose commit runs
the hook is refused too: nothing would commit the deferred write, and left staged it would refuse a fresh `lock()`
of the record on that context. A hook awaits or catches its writes: an ignored refusal is an unhandled rejection
and the outer write still commits. An object mutated in place after it was passed to the outer write is not
tracked and changes that write, the record of a holder's full update included. LMDB applies writes at commit in staging order, so there the hook's write lands
after the outer one.

**Hold handles and re-entrancy scope.** A hold handle stays registered on the resource instance
(`#lockHandle`) and on the link until `unlock()` is called. Writing through the returned record after
the acquiring transaction committed is fine (each write auto-commits as an ImmediateTransaction).
Taking the lock again in a second `transaction()` scope issues a fresh `lock()` call rather than
relying on the first hold still being re-entrant in that scope.
On a hold, `addTo()`/`subtractFrom()` stage nothing until the explicit `save()`, like `set()` (no
eager `update()`); an explicit `holder.update()` stages like any `update()` and commits with its
transaction. An abort marks the unsaved writes it discards `dropped`, so a holder whose pending
write (from `holder.update()`) was staged in the aborted transaction restages its changes at its next
`save()` instead of re-saving an orphan no transaction tracks (`recordLockHoldAddToAbort.test.js`).

An abort during the `acquireRecordKey` wait is covered single-threaded by "a transaction aborted while
lock() waiters are parked leaves the key unlocked" (`unitTests/resources/recordLock.test.js`), which
parks a leader there and a coalesced follower behind it.

### Phase 1: cluster-wide `lock()` over amortized per-record ownership (`recordLockCoordinator`)

> **Phase 1 contract: exclusion-only.** A cluster `lock()` guarantees exclusive _admission_ of a
> critical section, and successor freshness after a clean handoff while the key's home still holds
> that handoff's dependency set. It adds no fencing generation and does not confirm locked writes to a
> quorum, so **it changes nothing about how two conflicting writes resolve** and it does not promise
> freshness once that dependency set is gone. What it does do is stamp the holder's writes above every
> predecessor write the admission could see (harper#2540; "Stamping above the admitted state" above). Neither limitation is crash-only and both are reachable
> on a clean handoff.
>
> **§10 of the Phase 1 design below is the normative
> wording**: the routes into each limitation, why there is no caller-side mitigation, and the rule
> that none of it may be softened in the API docs. Read it before writing anything user-facing about
> `lock()`.
>
> One consequence bears on the code here rather than on the API: **the Phase 0 contract's relationship
> with ordinary writes is unchanged by Phase 1** — plain writes are still never gated and still
> resolve by last-write-wins, with no field added to them — which is the main thing the fenced arm
> would have given up. The fenced and quorum-confirmed alternatives are not built; harper#2540 took
> the stamp floor instead.

**Confirmation of locked commits** (`setReplicationConfirmationDefaults({ recordLocks })`,
harper-pro's `replication.recordLockConfirmation`, 1 by default where cluster locks are on). A native commit made while its link holds a
cluster-granted handle, or that has a write made through one, requests at least that many peer
confirmations, by the same rules as an explicit count. `releaseRecordLocks()` runs when the batch lands,
before its confirmation waiter starts, so the count is decided in `refuseUnconfirmable()` and kept on
the native handle (`lockConfirmation`), not the link. A link can have two batches in flight, and a
logged retry reuses the handle. Release ordering is unchanged: the key goes back at local commit, and a
confirmation failure afterwards finds it already released. This confirms the write to N peers. It is
not arm (c) below: the barrier gets no quorum floor, so the exclusion-only contract stands. When the
minimum governs (no explicit per-write count meets it), `lockGoverned(handle)` tells both registered
callbacks, so the replication layer can refuse the commit before submission while no peer is connected
and end the wait once the confirming peers are gone, rather than holding the caller for the full
confirmation timeout. A commit moves onto `settleCommitCompletions` for the lock default only when it
has a later link, so single-database writes keep `Promise.all`.

Phase 1 keeps every Phase 0 mechanism and adds a cluster step on top of it. Nothing in core registers
a `ClusterLockTransport`, so in a core-only build the machinery is inert and `lock()` behaves exactly
as it did in Phase 0 — the whole feature is gated on harper-pro registering a transport.

**Three levels at three very different rates.** This is the shape the design note argues for, and the
reason the arbitration rule is one node rather than a quorum:

| level      | rate                  | who owns it | what it costs                         |
| ---------- | --------------------- | ----------- | ------------------------------------- |
| home map   | operator reconfigures | harper-pro  | published out of band, never per lock |
| home node  | derived, free         | core        | a hash over the map's `homes[]`       |
| delegation | per key, bounded time | core        | 1 RTT cold, **zero** while it is live |

`transport.homeMap(database)` hands core `(generation, homes[], homeIncarnation)`, where `homes[]`
names every node that participates in record locks — a home refuses a delegation to any node the map
does not name, so a node absent from it can neither arbitrate nor lock. The map is
**operator-agreed and immutable per generation**: an administrator publishes it, peers agree on its
digest before the feature is enabled, and nothing a node observes — an unreachable peer, a restart,
a partition — changes it. Core never computes topology, never advances a generation, and never
proceeds without a map: no map means no agreed ring, and a ring guessed from whoever looks reachable
is exactly the asymmetric-partition failure a single arbiter exists to remove. The refusal appends the
transport's `homeMapUnavailableReason()`, since only harper-pro knows why it has no map and how an
operator establishes one. A key's **home** is
the rendezvous-hash winner over `homes[]` — chosen over a modulo because a generation change then
re-homes only the departing node's keys, and every re-homed key pays the recovery path on its next
lock.

**No consensus runs at any rate**, which is the point of the shape. An earlier revision agreed
`members[]` by single-decree consensus so an unreachable node could be rehomed automatically; that
was replaced on 2026-09-13 because the decision it automated — is this node briefly down, or gone? —
has a human authority who can simply state it. The price is stated rather than hidden: an
unavailable home's keys stay unavailable until an operator publishes a new generation. §4 of the
design note carries the reasoning and §9 records the rejected alternative.

A node that wants to lock `K` asks `K`'s home for a **delegation**: the exclusive right to admit
critical sections on `K` for a bounded time. While one is live, `lock()`/`unlock()` are pure Phase 0
— the local rocksdb key lock, no cluster message. **Releasing the application lock does not release
the delegation**, which is the whole amortization: a node writing the same record repeatedly pays one
round and then nothing, and the delegate is in practice the last writer. When another node wants the
key, its home recalls the delegation; the delegate stops admitting, drains what is in flight, and
writes the release.

**Two control entries, not four.** `LOCK_RELEASE = 12` and `LOCK_BARRIER = 13` are the lock action
nibbles in `auditStore.ts`. `LOCK_REQUEST = 9` and `LOCK_GRANT = 10` belonged to the Ricart–Agrawala
rule the design note replaces; that rule never shipped enabled, so those nibbles were **retired
rather than migrated** — and 9 has since been taken by eviction, which is why a migration was never
an option. Delegation request/grant/recall are unicast over the transport. The release stays on the
replicated log because it is what orders a handoff behind the delegate's own data writes; the
barrier (the recovery fence below) is on it because its log position is the whole point.

The release entry is written in its own transaction, with no primary-store write, and — unlike the `reload`
marker it is otherwise modeled on — **not** `LOCAL_ONLY`, because replicating it IS the send. Its
payload is `[1, key, requester, generation, homeIncarnation, counter, dependencies]`; the decoder also
accepts the historical five-field `[key, requester, generation, homeIncarnation, counter]` as unknown
lineage, no other length, and drops an unknown leading version, since a partially-understood release
would clear a delegation on terms the sender did not intend.

**`recordId` is null and the key rides in the payload.** A control entry carrying the locked key as
its record id answers `_writeUpdate`'s keyed dedup lookup at exactly the holder's stamp, and
`RocksTransactionLogStore.getSync` returns it ahead of the record's own audit entry — silently
dropping the holder's first write. That is why the key is in the payload.

**Fencing tokens are ordered, not merely unique.** A delegation carries
`(generation, homeIncarnation, counter)`, compared lexicographically. `homeIncarnation` is durably
persisted and monotonic, supplied by harper-pro, and advanced once per **coordination incarnation** —
a process start or a coordinating-worker restart. Coordinator state including the delegation counter
is per-thread, so a replacement coordinating worker that kept the same incarnation would re-mint
tokens its predecessor issued. A random incarnation would make a stale reply
identifiable but not _orderable_: a home that restarts and re-issues counter 1 after having issued
counter 50 would let a delayed counter-50 reply defeat its successor.

**The home always outwaits its delegate.** A grant's deadline on the home is the delegate's lease plus
`LOCK_LEASE_SKEW_MS`, and both sides measure on their own monotonic clock — no remote timestamp is
ever compared against a local one. So the delegate stops admitting first, and the home cannot re-grant
a key its previous delegate still believes it holds. The eviction rule is deliberately **asymmetric**,
and that asymmetry is the safety argument: a delegate may drop a delegation early, a **home may never
forget one before its expiry**.

**A coordinator never grants over live authority it cannot see.** Two different mechanisms, because
the two cases are different:

- **In-process transport swap** (a component reload re-registering a transport). The successor
  **adopts** the predecessor's delegations and grants in its constructor, before the predecessor is
  closed. The transport object changed; this node's delegations and the handles they admitted did not.
- **Cold start** (nothing to adopt: a process restart, or a worker taking coordination over from one
  that died). A previous incarnation may have delegations still admitting, and it left no record.
  Nothing external bounds them — the map is immutable, so its generation does not advance merely
  because a process or a worker restarted — so **core enforces this one itself**:
  `#grantableAfterMono` refuses to grant as a home until `DELEGATION_LEASE_MS + skew` after **that
  coordinator was constructed**. Not process start: `performance.now()` and `timeOrigin` are
  process-wide inside a worker too, so a process-anchored horizon reads as long elapsed in a
  replacement coordinating worker — and not thread start either, since a thread can take coordination
  ownership long after it booted. It costs availability on this node's own share of the ring and
  nothing elsewhere; an adopted successor inherits the predecessor's horizon rather than starting a
  new one, so a transport reload is free. A deployment that can prove a previous incarnation issued
  nothing overrides it through `ClusterLockTransport.grantableAfterMono`.

`Table.lockCoordinator` also does **not** close the coordinator when the transport merely goes away:
harper-pro unregisters without a standalone claim during a reconnect, and closing there would discard
this node's record of what it has granted. Only an explicit standalone claim clears it.

**A delegation is authority within one generation.** `#liveDelegation` compares the delegation
token's generation against the current one and drops it on a mismatch, because a generation change
may have re-homed the key to a node that knows nothing of this token. Bounding the window between a
delegate noticing a new generation and the new home granting is the design note's §4.3 drain —
operator-sequenced, and harper-pro's to hold, not core's. The home applies the rule to its own
grants once the drain has ruled on them: the first grant request under a new generation that passes
the quarantine expires every older grant that a drain (`quiesce`) reported outstanding on a delegate
the new `homes[]` no longer names (`#retireOlderGrants`), and a key whose own grant qualifies is
freed on its next request. An outstanding recall to a dropped node is what activation then has to
cover: harper-pro activates past it only when the operator attests the node stopped
(harper-pro#973), and otherwise waits out the lease. Expiring it serves that node's keys at once
instead of after its delegation lease. Every other older grant keeps its lease until its release or
expiry, including one whose recall was confirmed: that release follows the confirmation, and a
recall can confirm early while a renewal's inherited admission still runs. For those, the lease is
the backstop against an activation that came too early or a drain that missed a grant. A
drain-marked grant to a dropped node has no such backstop: activating past it is the operator's
statement that the node is stopped, so activating early there is the same operator error as fencing
a node that is still running.

**Recall revokes capability, not just admission.** Waiting for live admissions is not enough on its
own: a caller that staged a write and then called `unlock()` leaves nothing for a drain to wait on,
but its write is still uncommitted and would land after the successor was admitted. So a delegation
retains a revoker for every handle it admitted (`registerAdmission`), and surrender, expiry and
`close()` all call them. Each admission carries an `admissionId`, and `release(key, admissionId)` and
`registerAdmission(admissionId, revoke)` both take it back — an id rather than the delegation's token,
because a renewal changes the token while the admission survives it: a key's delegation can be replaced
while a handle is still open, and a release addressed by key from a superseded handle would decrement the successor's admission
count and let it be surrendered while its own callers were still inside — `handle.revokeLease()` expires the handle ahead of its lease, and the
commit-time fence in `DatabaseTransaction` then rejects the staged write immediately before the native
commit submits. That fence runs only when the transaction actually holds a lease-protected write
(`hasLeaseProtectedWrite`, reset by `clearWrites()`), so a bulk transaction of plain writes in a
core-only deployment pays nothing for it.

**A delegation outlives any one lock, and that is the amortization.** `DELEGATION_LEASE_MS` is
deliberately longer than the longest lock lease it will admit. A delegation sized to the caller's own
lease has no room left for the next lock, so every repeat `lock()` would renew and pay a round trip —
which is precisely the cost this design exists to remove. A delegate's deadline is also anchored at
the moment it SENT the request, not at the moment the reply arrived, so a delayed reply cannot give it
more time than the home is holding the key for; a reply that outlived its own delegation is discarded
rather than installed.

**`ts_R` is chosen before the write and lives only in the payload.** The writer takes the store's
monotonic timestamp for the holder's stamp and lets the control entry commit at its own fresh time, so
an entry can never land behind a peer's replication cursor.

**An entry's identity is bound to the node that wrote it.** `applyEntry` takes the author from the
audit header, never from the payload, and ignores a release whose payload names anyone else. Without
that, a peer could write a release naming another node and clear a delegation it does not hold. A
release also carries the **whole fencing token**, not just the counter, and is matched against the live
grant on all three components: a home that restarts begins counting again, so a counter-only match
would let a delayed release from a previous incarnation clear a live grant while its delegate is
still admitting.

**Bounded state.** Delegations are capped per table coordinator and per requester (a process-wide bound
is harper#2581), expiry work is bounded per
tick, and clean-handoff dependency sets have a separate, larger LRU cap. A fixed add-only Bloom
filter distinguishes a truly virgin key from an evicted dependency set while this coordinator has
observed the whole generation; after a cold start, ownership gap, or generation change, every
unremembered key conservatively takes recovery.

**Membership is fail-closed.** No agreed home map, no named homes, an unreachable home, a closed
coordinator, or a call on a thread that does not own coordination all reject with a retryable 503
rather than downgrading to a node-local lock — which would hand two nodes one key. An unreachable node
blocks only the keys it homes, which is the availability property the whole redesign exists for.

**An exhausted wait is classified from the last reply a home completed, never from a `timeout`.**
`#requestRemotely` races the home against the caller's remaining budget and
synthesizes `reason: 'timeout'` when the budget wins; that reply is this node's own deadline, not
something the home said, so it is evidence-free. `acquire()` keeps the last completed reply in
`lastCompleted`, bound to the `(home, generation)` that produced it; at the terminal branch it
re-reads the map and accepts an observation — the carried one and the pass's own reply alike — only
under the generation that is current then, since one can be activated while the last probe is in
flight. It classifies from what survives: a wait that watched the key held answers 423 even though its final probe was
cut short, while a later `not-home` — the fresher fact — still answers 503. It also stops before a
backoff that would reach the deadline, since the probe after it could only come back as that same
synthetic timeout. Do not restore "the last reply wins": the retry loop's final pass is by
construction the one most likely to be truncated, so that rule reports a contended key as a
coordination failure at random.

**`{ scope: 'node' }`** opts out of the cluster step and keeps exact Phase 0 semantics, which by
design permits simultaneous holders on different nodes. A defaulted scope is `'node'` on a table
declared `replicate: false` — it has no cluster to lock across, and the transport an operator registers
for the database must not re-scope it (harper#2716) — and `'cluster'` otherwise, which includes a table
whose declaration omits `replicate`, since that is the replicating default. The default is read from
`Table.replicate` by `resolveLockOptions` at the one call in `Table.lock()` and again after the native
wait by `rescope()`, so a call follows the declaration current when it acquires — a redeclaration
mid-wait re-scopes it ("re-reads the declaration after the native wait" tests) — while registering a
transport never does. For that, `Table.replicate` is refreshed on redeclaration and catalog reload, and a
redeclaration is persisted against the durable primary row, not the possibly stale static. A hold already granted keeps the scope it was
granted at: a `replicate` change re-scopes later calls, not live handles — **not enforced**, so drain holds
before changing a live table's `replicate` from `false` to `true`. Pinned by "a table that does not
replicate" in `unitTests/resources/recordLockCluster.test.js`. An **explicit**
`{ scope: 'cluster' }` with no transport rejects 503 rather than silently returning the weaker lock,
and a transaction that already holds a key node-scoped cannot take a cluster lock on it (409) —
including through the concurrent-lock coalescing path, where a follower would otherwise inherit the
leader's weaker handle.

**Routing and exclusion from record surfaces.** The replicated-event consumer in `Table.ts` dispatches
the release entry to the table's `LockCoordinator` before it resolves a resource, so it never reaches
`_writeUpdate`, and `stageWrite` keeps it off the per-key write chain. Every surface that reports
audit entries as record activity filters it through `isLockControlType`: the subscriber listener
(ahead of the `rawEvents` branch, which otherwise forwards every type verbatim), the
`subscribe({ startTime })` replay, the `previousCount` backfill, and `getHistory()`.
`getHistoryOfRecord()` excludes it already by matching on record id.

**Rolling upgrade.** Unlike the reload marker this entry is modeled on, the lock nibble is not
`LOCAL_ONLY`, so a peer that does not understand it must not be sent it. harper-pro gates the send
path on a **versioned** `recordLocks` capability: the versions are mutually exclusive and a node
advertises exactly one, because a cluster running both arbitration rules would have two independent
arbiters for one key.

**Audit-log surface.** The release entry appears in `read_audit_log` with a null record id and type
`lockRelease`. That is deliberate — it is protocol traffic on the table's own log — and it is what
makes control-entry volume per lock a thing the measurement gate (harper-pro#824) has to report.

**Dual-clock (harper#2412 / rocksdb-js#811).** Phase 1 keeps Phase 0's stamping — the pinned
acquisition clock, the handle's version floor, and the mixed-transaction rules — unchanged. Nothing in
the delegation path assigns a record version.

**Successor freshness.** A clean release carries the delegation's inherited `(origin → position)`
set. The home merges the trusted release origin at the release entry's own log position, retains the
result after clearing the grant, and sends it with the successor grant. The successor remains pending
and recallable until `ClusterLockTransport.establishLockFreshness()` has made every dependency applied
and visible. Missing lineage selects the recovery barrier, which harper-pro's transport
(`replication/recordLockFreshness.ts`) answers by draining every other home-map member; failure or
timeout returns 503 and hands the grant back without discarding retained lineage. The cached-delegation
branch does none of this work. harper-pro#822 supplies the operator-agreed home map and the transport.

**Recovery fence.** The recovery barrier's position is a `lockBarrier` control entry (nibble 13,
payload `[1, nonce]`, harper#2625): a replicated no-op the probed member commits after the probe, so
it is appended after every transaction that member had committed — the one ordering no log-key head,
received tail, or sender-emitted marker gives, since entries are appended in commit order rather than
key order. `writeLockBarrier(database, table, nonce)` in `recordLockCoordinator.ts` writes one — strictly
this node's own commit through `Table.writeLockControlEntry`, never the transport's `writeControl`
hook, since the caller is the transport and the fence must be a position in this origin's log — and
resolves to the entry's log position; the transport supplies the nonce it will match the entry on.
The coordinator ignores the entry on receipt, and every `isLockControlType` exclusion above covers it. `establishLockFreshness()` receives the wait remaining
on the lock deadline. The harper-pro operation and drain are harper-pro `replication/recordLockFreshness.ts`
(harper-pro#822); a recovery marker with no barrier fails closed.

### `withKeysLocked`: every declared key, before the transaction exists (`Table`/`DatabaseTransaction`)

`Table.withKeysLocked(ids, callback)` (harper#2707) is how a plugin holding its own keyspace runs a decision over
several keys. It is not built on `lock()`, because `lock()` reloads the record and stages a write while acquiring.
A second key would then be acquired with writes already staged, and its ordering would be best-effort.
`withKeysLocked` instead takes each id's native key lock (`acquireRecordKey`) in the order of its lock key, so callers
naming the same keys in any order cannot deadlock. The order and the self-wait checks follow the lock key, not the
record key: for a non-string `x`, `x` and `[x]` are distinct records but one lock (`lockAttemptKey`), so each declared id
is checked under both record keys, and `keyLockAliases` makes a `lock()` on the other one refuse rather than wait. The
caller keeps running while the call waits, so the self-wait checks run again before each later key and once all are
held (`refuseCallerOwned`). It then opens a fresh transaction and runs the callback.

The transaction's version comes from the ordinary path: a fresh `DatabaseTransaction` has no timestamp, so its
first write takes a native, origin-floor-admitted key from `reserveLocalKey`. That happens after the last lock is
held, so every holder's writes outversion the previous holder's. An explicit timestamp would be wrong:
`reserveLocalKey` keeps an explicit value as the record version even below a recovered floor, where it loses to
last-write-wins. A record whose version is ahead of the local clock (a future timestamp or tombstone) is covered
the way `lock()` covers it (harper#2540): after the last lock is held, each key's `admissionFloor` is claimed through
`admissionStamp` before the transaction exists, so every local key the transaction reserves, an unlocked write's
included, is above every admitted version. A floor beyond `storage.maxLockClockSkew` refuses the call.

The handles are enlisted (`enlistKeyLocks`) on the root, which `txnForContext` claims for the locked table's
database. Until the transaction settles, `admitRequestWrite` refuses a write staged on any other link (400): another
database's link commits separately and is not lease-fenced, so the locks could not cover it, and a source hook the
commit runs gets the keyed context too. They live in `keyLocks`, not `recordLocks`, and
`commit()` refuses any application commit while the callback runs (`keyLockCallbackOpen`), written or not: a written
one makes part of the decision durable early, and an empty one still lands a later link's writes, ends the scope
(`endsScopeUnwritten`, which `keyLocks` also blocks) or moves the read snapshot. `lock(..., { hold: true })` on a
declared key is refused with 409, since the scope's exit releases the handle a hold would outlive it with, and a joined
`unlock()` detaches its instance without releasing the key. The open-transaction monitor skips its read-only close-out
commit while the callback runs, so that commit cannot be refused, and aborts an idle scope once a key's lease has
lapsed. Every path that hands a context a fresh transaction starts from an empty or released slot, so the root stays
in its context's slot until the transaction settles (`keyLockPinned`: `releaseContext` keeps it, `transaction()`
refuses to replace it; `unpinKeyLocks` then releases it). `admitRequestWrite` refuses a write once the root is no
longer open, with the scope's own reason (`keyLockScopeEndedError`); the final commit runs its pre-commit hooks while
the root is still open, so their writes are part of it. The call rejects even if the callback returns. A callback that only read has no
submission to fence, so the call also checks each lease when the callback returns. A nested call is refused: its
transaction would commit before the outer decision, and its keys would be taken out of canonical order.
`recordLockFor` consults them, so a node-scoped `lock()` on a declared key re-enters instead of waiting on itself. A write on a
declared key, including a static `put` with no handle of its own, takes the key's handle in `save()` and is
lease-fenced and held for commit like a `lock()` write.
Keys that were only read are checked before both submission paths (`lapsedLock`, and the iterator-replay re-save)
and retained for commit too. A key lock is never released before its scope's last submission, so these checks
treat release like lapse. After submission the guarantee is `lock()`'s: commit holds last until the commit
settles, or until `commitConflictBudget` for an overdue logged commit.

## Phase 1 design: amortized per-record ownership

Design note for harper#2498 / harper-pro#822 (Phase 1 of harper#483). It replaces the
Ricart–Agrawala arbitration rule the harper#2498 branch originally implemented. Phase 0 (harper#2462) is
unchanged and remains the local primitive everything here builds on.

Planning review cleared this design over ten rounds; the rounds that changed it are recorded in the PRs harper#2498, harper#2613, harper#2627 and harper#2667.

### 1. The problem with what was on the branch

`table.lock(id)` on the branch ran Ricart–Agrawala (removed by harper#2498): the requester wrote
`LOCK_REQUEST` and waited for a `LOCK_GRANT` from **every** participant. Core set `agreedDown` for nobody, so nothing is ever excluded from that set, and harper-pro#822 states the
consequence in its own limitations list: a crashed peer blocks new cluster locks for its databases
until it leaves `hdb_nodes`. Unanimity is not a high-availability protocol.

Two costs follow from the same rule. Every acquisition is `P+1` durable commits and up to `P²−1`
frame deliveries for `P` participants (each participant's grant is a transaction-log entry
replicated to every subscriber), and every acquisition pays a full network round even when the same
node locked the same key a millisecond ago. `P=12` — a size we run today — is 13 commits and 143
deliveries **per lock**.

### 2. The invariants

**Only the first of these two ships in Phase 1**, and the second is narrowed rather than met. They
are stated together because they are what the design is _aimed_ at and what the deferred arms would
close; §10 is the normative wording for what `lock()` actually promises, and it is the text to read
before writing anything user-facing.

> **Exclusive admission.** At most one node may admit a critical section for
> `(database, table, key)` at any instant. Successor authority must exclude every predecessor
> _capability_ that can still admit or commit — not merely every predecessor handle.
>
> **Successor freshness.** A node admitted after a predecessor has applied the predecessor's
> committed writes to that key before it admits.

Freshness holds unconditionally on the clean-handoff path (§7.1). It is **explicitly narrowed on the
recovery path** (§7.2): a barrier over reachable members cannot observe a write the crashed
predecessor committed but never replicated, so the invariant as written is a promise this design
cannot keep in recovery mode for free.

**That narrowing is the shipping guarantee.** The §10 decision is **exclusion-only** (§7.3 (b)):
`lock()` promises exclusive _admission_, and successor freshness after a clean handoff _while the
home still holds that handoff's dependency set_ — a home restart, home-map change or cap eviction routes
the successor to the recovery barrier even after a clean release. It promises
neither conflict-ordering fences nor quorum-confirmed settlement, so the exclusion invariant above
ships narrower than it is written on two counts — the commit half holds only up to the
pre-submission expiry fence, and a predecessor's write the successor could not see can still outrank
its successor's under LWW. §10 states exactly what is and is not promised and is the normative wording.
The two arms that would close the rest are not built: harper#2540 instead stamps a successor above
every predecessor write its admission could see. Where the sections below describe fenced or
quorum-confirmed mode, they describe arms that remain unbuilt.

They are separate, and expiry establishes neither on its own. Phase 0 enforces part of the first:
expiry is checked synchronously on every staged write and again immediately before the native commit
submits (the `hasLeaseProtectedWrite` fence in `DatabaseTransaction.performCommit()`). That fence is reused unchanged — only the thing
that issues the lease changes — but it neither settles an already-submitted commit nor makes an
asynchronous replica fresh, which is what §6 and §7 are for.

### 3. Structure

Three levels, at three very different rates.

**Level 1 — the home map (rare, operator-agreed, immutable).** Per database, a map
`(generation, homes[])`, published by the operator through harper-pro and never derived from
liveness. It is immutable for the life of its generation: nothing a node observes — an unreachable
peer, a restart, a partition — changes it. Consensus does not appear at this level at all; agreement
is that every node holds the same generation, checked by digest before the feature is enabled (§4).
A node that cannot obtain the current map stops acting.

**Level 2 — the home node (derived, free).** Within a generation the arbiter for a key is a
rendezvous hash over `homes[]` (§4.4). A single arbiter per key is trivially exclusive, which removes
the entire grant state machine — no deferral queues, no `(tsR, nodeName)` tiebreak, no synthesized
grants, no split votes, no `INQUIRE`/revocation protocol.

**Level 3 — the delegation (the amortization).** A node that wants to lock `K` asks `K`'s home node
for a _delegation_: the exclusive right to admit critical sections on `K`, for a bounded time. With
a live delegation, `lock()`/`unlock()` are pure Phase 0 — the local rocksdb key lock, no cluster
message. Releasing the application lock does **not** release the delegation. So a node writing the
same record repeatedly pays one round, then nothing, and the delegate is in practice the last writer.

```
first lock on K from node B            steady state (B keeps locking K)      C wants K
  B → home(K): DELEGATE(K)               B: local key lock only                C → home(K): DELEGATE(K)
  home → B:    GRANTED(K, tok, until)    (zero cluster messages)               home → B: RECALL(K, tok)
  B: local key lock, run                                                       B: drain (§6), RELEASE entry
                                                                               home → C: GRANTED(K, tok+1, …)
```

Delegations are **volatile**; the home map is **durable, and written by an operator**. That split is
the design: the only durable, agreed state changes at the rate an administrator reshapes the cluster,
never on an acquisition and never on an ordinary write.

### 4. The home map

harper-pro owns this, because it owns topology. The map is **operator-agreed and immutable per
generation**: an administrator publishes it through harper-pro, and no node ever derives, proposes or
advances one from what it observes.

#### 4.1 What core consumes

Per database, `(generation, homes[])`:

- `generation` is a monotonic number. It is the high-order component of the fencing token (§5.1), so
  it must never go backwards, and a delegation minted under one generation is not honoured under
  another.
- `homes[]` names **every node that participates in cluster record locks** for the database — not
  only the ones an operator thinks of as arbiters. It is one set and not two because a home refuses a
  delegation to any node the map does not name (§5), which is what keeps a decommissioned node from
  taking one: a node absent from `homes[]` can therefore neither home a key nor lock one. Rendezvous
  hashing then makes each listed node the arbiter for its own share of the ring, so the second list
  would buy nothing. It is still a **lock-participation map, not a residency directive** — it says
  who may arbitrate and lock, not where records live — and it is not derived from `hdb_nodes`, which
  is LWW-replicated and therefore not agreed.

Core fails closed when no map is available and never guesses a ring. `homeIncarnation` (§5.1) rides
alongside as the one remaining durable per-node datum: a monotonic counter persisted by harper-pro
with the node's own identity, and advanced once per **coordination incarnation** — §5.1 states the
rule, and it is not once per process.

**Agreement is a digest comparison, not a protocol.** Before the feature is enabled for a database,
peers exchange a digest of `(generation, homes[])` and refuse to participate on a mismatch. There are
no ballots, no acceptors, no promises and no configuration certificates, because nothing is being
decided at run time — the decision was made by the operator and published.

**A digest check is not a freshness check**, and §4.3 is where that is paid for. It proves two nodes
that can talk to each other hold the same map; it cannot tell a node that its own map is a generation
behind, because a stale map is internally consistent. Nothing here bounds a node that never receives
a new generation — only §4.3's staged transition, with acknowledgements bound to incarnation and one
durable activation record, does.

#### 4.2 Why the operator, and what that buys

The hard question in an ownership map is not _how_ to change it but _whether to_: an unreachable
node may be briefly down or permanently gone, and those want opposite answers. A protocol that
decides for itself has to infer intent from timeouts, and the price of inferring it safely is a
durable consensus subsystem. Round 2's counterexample is the proof, and is kept here so the cheap
version is not reinvented:

> Generation `g` = `{A,B,C}`. `A,B` accept successor configuration `X = {A,D,E}`; `X` installs and
> stays live on `D`/`E` renewals. `B` restarts and forgets its acceptance; `C` never learned `X`; `A`
> is unreachable from `B`/`C`. After any quarantine, `B` and `C` observe generation `g` expired and
> accept a different successor `Y = {B,C,F}`. `X` and `Y` now renew on disjoint majorities and derive
> different homes for the same key.

Waiting out old leases cannot extinguish a configuration that has already been chosen and renews on
its _new_ membership, and there is no timing argument that substitutes for persisted promises. An
operator-published map does not have this shape at all: there is exactly one authority, it is
external, and a node either holds the published generation or refuses to act.

So the intent that a protocol would have had to infer is simply **stated**:

| the operator means                         | what they do                                      | what the cluster does                                                 |
| ------------------------------------------ | ------------------------------------------------- | --------------------------------------------------------------------- |
| this node is temporarily down              | nothing                                           | its keys fail closed; every other home keeps serving                  |
| this node is permanently gone, or replaced | stop it, then publish generation `g+1` without it | §4.3's staged transition, then its keys are served by their new homes |

The cost of that is stated just as plainly, and it is the reason this is a decision rather than an
optimization: **an unavailable home's keys stay unavailable until an operator acts.** Automatic,
failure-driven rehoming is not deferred work — it is the thing being declined, and it returns only if
§10's measurements show the manual path is operationally unacceptable.

#### 4.3 Changing the map, and restarts

A generation change is **fail-closed and operator-sequenced**, because the danger in any ownership
change is a key acquiring a second arbiter while a delegation issued by the first is still live.
Delegations are volatile and bounded, so the transition is a drain rather than an agreement — but
publishing `g+1` is not by itself what stops `g`, and the note must not pretend otherwise:

1. **Stage** `g+1` to every node named in `homes(g)` and in `homes(g+1)`.
2. **Quiesce.** Each of those nodes acknowledges that it has stopped granting and stopped honouring
   delegations under `g`, and **its acknowledgement carries its `homeIncarnation`** (§5.1). A node
   that does not acknowledge must be **externally fenced** — stopped or powered off —
   before the transition may continue. This is the step that carries the whole safety argument, and
   it is why the operator, not a protocol, is the authority: **declaring a node removed is not a
   fence; stopping it is.**
3. **Drain.** Wait `maxDelegationMs + skew` after the last acknowledgement or fence. That interval
   bounds every delegation `g` could have issued before it stopped. A node's own drain proof
   (harper-pro#856) replaces the wait for that node. A fenced node needs none, because nothing on it
   can commit. **Isolating a node is not fencing it**: a handle it admitted can still commit, and where
   peers keep digest agreement across a partition, as harper-pro's do, it keeps homing its own keys
   under `g`.
4. **Activate.** One **durable activation record**, issued by the control plane, carries the staged
   generation, the routing-capability version (§4.4), every acknowledgement with the incarnation it
   was given under, the external-fence attestations, and a not-before instant. A node answers
   `homeMap()` with `g+1` only once that record is active. Grants then resume under `g+1`; keys whose
   home did not move are affected by the drain exactly as much as keys that did, because an unchanged
   home is still a new arbiter under a new token prefix.

**An acknowledgement dies with the incarnation that gave it.** Round 10's counterexample, and the
reason step 2 records an incarnation rather than a node name: `A` acknowledges quiescence, then
restarts during the drain. Its new incarnation has none of that state and still holds `g` locally.
If the operator activates `g+1` on `A`'s old acknowledgement, `A` waits out its own §4.3 restart
quarantine and then serves `g` indefinitely, alongside whoever `g+1` homes those keys on. Binding the
acknowledgement to `homeIncarnation` invalidates it the moment `A` restarts, so activation blocks
until `A` re-acknowledges in its new incarnation or is fenced.

The record is **one-shot per reconfiguration, not a renewal**. Steady-state locking never contacts
the control plane; only a transition does. That is the whole distinction from the continuously leased
generation capabilities §9 rejects, and it is why this is a strengthening of the chosen design rather
than a move toward that one.

**Why step 2 is not optional.** Without it, a node that never receives `g+1` keeps serving `g` from
its own retained copy, and nothing in a one-time digest check can tell it that its internally
consistent map is stale. `A` and `B` hold `g={A,B}`; `A` partitions; the operator declares `A`
removed and publishes `g+1={B}`; `B` drains and re-homes `A`'s keys; `A` — still running, still
consistent with itself — grants one of them to whoever it can still reach. Two holders under one key.
A drain measured from _publication_ does not bound that, because `A` never stopped.

**The generation is also monotonic, and enforced as such.** A node refuses a map whose generation is
below one it has already acted under, per database — the scope the generation itself has. Core's half
lasts as long as the coordinating thread; remembering it across a restart, and across threads, is
harper-pro's. The rollback route here is a configuration
restore or a partial publish rather than a protocol bug, which is exactly why it is refused rather
than assumed away: a generation is the high-order component of every fencing token (§5.1), so
re-minting under an older one issues tokens ordering _below_ ones already handed out. Core enforces
this for the life of its process; remembering it across a restart is harper-pro's half.

**A restarted home is the one interval core enforces itself.** Delegations are volatile, so a cold
coordinator has no record of what a previous incarnation granted, and the generation does not change
on a restart — there is no external event to hang the interval on. Core therefore refuses to grant as
a home until `DELEGATION_LEASE_MS + skew` has elapsed **since that coordinator was constructed**, on
its own monotonic clock. It need not remember what it granted, only that everything it could have
granted has expired.

**Construction, not process start and not thread start**, because neither of those is sound. A
worker's `performance.now()` and `timeOrigin` are process-wide, so a process-anchored horizon reads
as long elapsed in a replacement coordinating worker; and a thread can take coordination ownership
long after it booted, so a thread-anchored one has the same hole. Construction is the earliest
instant core can prove nothing else was granting under. Where a predecessor's authority _is_ known —
an adopted transport swap, or an unregister and re-register inside one thread — the horizon is
waived or carried rather than recomputed.

`ClusterLockTransport.coordinationIncarnation()` supplies the owning coordinator's construction-time
identity even while `homeMap()` is withheld for activation or peer agreement. Agreement becoming
available is not a takeover: the first-ever waiver survives, and a restarted home keeps its full
construction-time quarantine rather than starting another interval at agreement. A real incarnation
change or ownership gap still re-arms the horizon. Adoption carries the predecessor's ownership clock
and its incarnation together, including an unknown incarnation: a successor's new identity cannot
prove the older interval was safe. Transports without the optional hook retain the conservative
`homeMap()` fallback.

That quarantine costs availability, and the cost is real: for keys a node homes, the first cluster
lock after a cold start waits out the interval — per table, from each coordinator's own construction
(or, where the transport supplies `coordinationStartedMono()`, from the database's ownership epoch, §4.5),
so a table first locked an hour after the restart still pays it. It does not affect keys homed
elsewhere — the node acquires those immediately — and it is bounded by the delegation lease, not by
an operator's response time. A deployment that can prove a previous incarnation issued nothing (a
fresh database, a first start) may override it through the transport, which is the only party that
knows that.

**Ending the quarantine by recall instead (harper#3254).** The timer exists because you cannot recall
what you cannot reach. When every ring member _is_ reachable, the same guarantee can be established
rather than waited out, exactly as a planned transition's quiesce step does (above): the restarted
home asks every member of `homes[]` to recall every delegation it holds from this node **below the
home's current incarnation** — `LockCoordinator.recallFromHome` on the member drains and releases each
one through the ordinary `onDelegationRecall` path, surrenders already in flight included, and
resolves only when nothing on that node can admit or commit under any of them. Once every member has
answered, the transport attests the incarnation through `ClusterLockTransport.quiescedIncarnation()`,
and a coordinator coordinating under exactly that incarnation drops both halves of its quarantine on
its next refused grant (and reports `unprovenOwnershipMs() === 0`). What it keeps is a retirement
record from this incarnation: a coordinator closed and re-registered inside the same process issued
under the current incarnation, which the recall did not ask about.

Four properties carry the argument, and the transport owes all four:

- **Completeness is over the agreed ring**, never over whoever answered. A member that is
  unreachable, rejects the operation (an older build), answers for another incarnation or generation,
  or answers anything other than the exact confirmation leaves the round incomplete and the timer in
  force. The round is retried while the thread coordinates the database and the incarnation stays
  unattested; a later-built table coordinator benefits from the attestation too, which is why the
  retries do not stop at the timer.
- **Below, not "the previous incarnation".** A home that restarts twice inside one quarantine still
  has its i-2 delegations live on members, and i-1 never granted anything to answer for. The member
  filters on `token[1] < incarnation`, under the generation named by the request and the home named by
  the authenticated caller, and the answer echoes both so the home can bind it.
- **The local answer covers every thread.** A member's own sweep runs on its coordinating thread
  and cannot see a handle a sibling thread holds under a relayed admission, so on a
  coordinating-worker takeover the transport fences every sibling's relayed handles before it counts
  this node's answer, and moves ownership only once the previous owner thread has exited (its own
  handles die with it, and an exit commits nothing out of submission order).
- **A late grant from the dead incarnation is surrendered, not admitted.** The member stamps every
  request in flight to that home with the recalled bound before it waits on anything, so a reply that
  was already in the socket when the home died is handed back on arrival (`PendingRequest.recalledBelow`).

The attestation is per incarnation and not per generation: a live delegation from an earlier
incarnation can only exist under the generation that incarnation last activated, and activation is
durable before any grant, so the restarted incarnation reads the same generation; a later generation
change drains under this section's transition and the incarnation has not changed. An incarnation
change — a coordinating-worker handoff bumps it for every database the node coordinates — re-arms the
quarantine and needs its own round. Freshness is untouched: a key whose lineage the restart lost still
takes §7.2's recovery barrier.

#### 4.4 Routing — exactly one algorithm

`home(K) = argmax_{m ∈ homes} H(nodeName(m) ‖ 0x00 ‖ canonicalKey(K))`, ties broken by the lexically
greater `nodeName`. Rendezvous (highest-random-weight), **not** modulo indexing: a generation change
then moves only the keys homed to a departing node.

`canonicalKey(K) = utf8(database) ‖ 0x00 ‖ utf8(table) ‖ 0x00 ‖ orderedBinary(key)`, using the same
ordered-binary key encoding the primary store already uses, so two nodes cannot disagree about the
bytes.

**`H` and `canonicalKey` are versioned by the protocol capability, not by the generation.** A
generation is operator-published and says nothing about which hash a binary implements, so two
binaries can accept the same map and still derive different homes for a key — two arbiters, no
disagreement anyone can observe. The routing version therefore rides on the mutually-exclusive
`recordLocks` capability that already gates this protocol (§11), so nodes that would hash differently
cannot both be enabled in one cluster.

#### 4.5 Restart availability: planned, rolling and unplanned (harper#3768)

§4.3's quarantine and the harper#3254 recall are each sound, and together they still leave lock
failures on every restart, because they answer only half of what a restart raises. A restarting node
is a **home** for its share of the ring _and_ a **delegate** for keys it locked elsewhere, and a
restart is **planned** (a deploy, a component reload, a rolling worker restart, an upgrade) or
**unplanned** (a crash, an OOM, `kill -9`, host loss). central-manager#603 is blocked on the result:
on harper-pro 5.3.2, which predates the harper#3254 round, every deploy cost about 365 s of immediate
503s on the restarted node's homed keys, re-armed by each table's first lock and by every
coordinating-worker move. With the round in place, three gaps remain:

- **G1 — the delegate side.** A home's grant to the restarted node outlives that node's incarnation.
  A recall reaches the new incarnation, which holds no such token and confirms
  (`onDelegationRecall`'s unknown-token branch), so the home waits for a release that never comes.
  Every key the node locked in the last delegation lease, homed elsewhere, is then denied to every
  other node for up to `DELEGATION_LEASE_MS + skew` — and to the node itself, since a confirmed recall
  blocks renewal. A rolling worker restart pays this as much as a crash does.
- **G2 — refusals that will end in seconds fail at once.** `quarantine`, an unreachable home and an
  ownerless relay each fail the `lock()` immediately. While the round's first pass is in flight a
  restarted home refuses every key it homes, and every caller fails — although the pass takes about a
  round trip and the default lock wait is 30 s.
- **G3 — a per-table clock.** Where the round cannot attest (during a rolling upgrade, a member on a
  build without the operation), each table's horizon runs from its own coordinator's construction,
  so a table first locked an hour after the restart still pays 365 s.

**(1) A delegate retires its own dead epochs at its homes (G1).** The unit is a **delegate epoch**,
per database: the value of the node's durable incarnation counter at the moment this database's
coordination was last assigned on this node — at process start, or when this database's owner was
handed off. It is deliberately not the node-wide `homeIncarnation`. A handoff of one database bumps
that counter for the whole node while every other database's owner stays alive and keeps admitting
under its delegations, so "below the current incarnation" would name live authority: a node whose
worker W1 owned database X and died, while W2 still owns Y and holds a delegation for a key homed on
B, would retire W2's grant at B, and B could grant the key to a third node while W2 still admits.

A delegation request carries the requesting database's epoch (`DelegationRequest.delegateEpoch`,
supplied per database by `ClusterLockTransport.delegateEpoch?()`); the home records it on the grant
and refreshes it on renewal. When a database's coordination is assigned at epoch `e`, its harper#3254
round also asks each member to **retire every grant for this database issued to this node below `e`**
(`retireDelegateEpoch(database, delegate, below)`, on the member's coordinating thread). Each is
expired with its lineage dropped, so the key's next holder takes §7.2's barrier: the dead epoch may
have committed under it and released nothing. The member keeps the bound as a per-database floor for
that requester: a later request tagged below it is refused, so a request a dead epoch left in flight
cannot re-create a grant, and a notice at or below the floor is a no-op. The delegate is the
authenticated principal of the call, never a payload field; a malformed epoch or bound is rejected,
not read as an untagged legacy request.

It is sound because the statement is the delegate's own, about one database, made only once that
database's earlier epochs cannot admit. A process restart ended them all. A handoff assigns epoch `e`
to a database only after its previous owner exited and every worker acknowledged fencing its relayed
handles for that database (`recordLockOwnerFor` awaits both the bump and `broadcastOwnerlessAndWait`
before `assignOwner`). That is the precondition the round's own local recall answer already relies
on, including its open dependency: an exited thread's submitted native commit is not cancelled, and
exclusion rests on it keeping its submission order (rocksdb-js#865), which this change neither
strengthens nor claims to. A grant tagged `e` is the new epoch's own and is not below `e`; an
untagged grant, from an older requester, is never retired, and a member's reply without `retired`
is not counted as a retirement. The retire runs in the round's recall phase, after every member
answered the probe: freeing a key while some member is unreachable only moves its failure to the
recovery barrier, which asks every member.

**(2) A refusal that will end soon is waited out (G2).** Every wait reuses `#acquire`'s existing
deadline loop — one absolute deadline across every pass and handoff, the last-completed-reply
classification, late-grant surrender — and only stops treating these outcomes as terminal:

- **A home inside its quarantine** replies with what remains (`quarantineMs`), or `recovering: true`
  while this incarnation's round is in flight (`ClusterLockTransport.restartRecovering?()`). The
  requester waits when the home is `recovering` or `quarantineMs` fits its deadline, and otherwise
  fails fast as today. A home whose incarnation is not yet known (harper-pro, while booting) answers
  the same `recovering` refusal instead of today's `generation`, which the requester rightly treats as
  a configuration mismatch.
- **An unreachable home** and **this node's own withheld home map while it boots** are retried for at
  most `HOME_RESTART_RIDE_THROUGH_MS` (10 s) of the deadline, each request also bounded by what that
  window has left — today `#requestRemotely` races one blackholed request against the caller's whole
  budget.
- **harper-pro's owner relay** retries an ownerless database, and an acquire failed because its owner
  departed (`failRelayAcquiresForDatabase`), against the same deadline instead of answering 503.

Retries back off with jitter from `retryAfterMs` (at least 250 ms for these outcomes) rather than the
contended loop's 25 ms, so a thousand callers parked on a restarting home cost a few thousand
requests a second at most, not forty thousand. A wait that runs out ends 503 and never `contended`.
The cached-delegation path, node-scoped locks and ordinary writes reach none of it.

The ride-through is bounded by the **lease** as well as the timeout. `Table.lock()` takes the native
key, and starts its lease, before the cluster step; a round that lands after that lease expired
cannot join the handle (`joinClusterRound`) and fails 503 anyway. So core caps the cluster wait at
what the handle's lease leaves, and the promise is narrowed accordingly: a restart window is ridden
through only up to `min(timeout, lease)` — 30 s each by default. Holding the key across a longer wait
would need an acquisition reservation that starts the protected lease at admission, a change to the
Phase 0 handle this does not make.

**(3) The quarantine runs from the database's ownership epoch, not from the table (G3).**
`ClusterLockTransport.coordinationStartedMono()` supplies the monotonic instant the database's current
delegate epoch began on this node: its assignment, or process start. harper-pro reads it on the main
thread, where `performance.now()` shares one origin with every worker thread, and every earlier
coordinator of that database on this node had stopped by then — the old process is gone, or the old
owner exited before the assignment. A coordinator built later anchors both halves of its quarantine
there instead of at its own construction. A live coordinator that observes a different incarnation, or
loses and regains ownership, still re-arms from that moment, because core cannot see what coordinated
in between. Without the hook, or if it throws, construction stays the anchor.

**Planned restarts need no protocol of their own.** The obvious candidate is a shutdown drain that
stops granting, surrenders and recalls everything, then persists a clean-shutdown marker that lets
the next incarnation skip its quarantine. It buys nothing that (1)–(3) and the round leave on the
table, because after a home restart **every** key it homes takes §7.2's recovery barrier
(`#freshnessFor` answers `null` once `#trustVirginKeys` is lost), and every key the node released
names it in its successor's lineage. harper-pro's transport asks each named origin — every other
home-map member for a recovery — for a fresh barrier (`recordLockFreshness.ts`, `awaitBarrier`). So:

- **Every member up:** the round attests in about a round trip, which (2) waits out; a marker saves
  only that round trip.
- **A member down:** a marker would end the quarantine, but every lock on the restarted home's keys
  then fails at the barrier, which needs that member.
- **Surrendering this node's delegations at shutdown** hands each key back with lineage naming this
  node, so its successor still waits for this node to return; (1) frees the same grants a round
  trip after it does.
- **Recalling this node's grants at shutdown** only moves the round's drain from boot to shutdown,
  holding the deploy open for any critical section a peer is inside.

A rolling worker restart is therefore an ownership handoff, an incarnation bump, a round, and one
recovery barrier per key on its next lock, with every refusal in between waited out by (2); a process
restart adds the process's own downtime.

**What stays unavoidable, and its bound:**

- **A home's keys while the home is not running**: the downtime itself, seconds for a worker handoff
  and the restart for a process. (2) hides it from a caller whose `min(timeout, lease)` outlasts it,
  up to the 10 s an unreachable home is retried for.
  Removing it needs a second arbiter for those keys during the restart — a deputy home — which is the
  runtime re-homing §4.2 declines; an operator expecting a long outage can re-home through §4.3.
- **Any key whose freshness needs a stopped member**: unavailable until that member returns. That is
  every key a restarted home serves while some other member is down (its recovery barrier asks every
  member), every key whose lineage names the stopped member, and every key a crashed delegate held,
  once its grant has expired without a release. This bound dominates all the member-down cases below:
  the quarantine and the delegation lease are not what decides them.
- **A home restarted while a member is unreachable**: `DELEGATION_LEASE_MS + skew` (365 s) from the
  database's epoch start, or until the member returns and the round completes. The member may be
  partitioned and admitting under a delegation this home issued, and nothing tells that apart from
  dead.
- **A crashed delegate that has not restarted**: its grants hold their keys until they expire, 365 s
  after grant or renewal at most, for the same reason. (1) frees them once it restarts.
- **The first lock on each key after a home restart** pays §7.2's barrier: a round trip to each other
  member plus its replication backlog.

Shrinking the delegation (sizing it to the requested lease, with a persisted high-water mark bounding
a restarted home's quarantine) would shorten the 365 s bounds, but under the barrier bound above it
changes no member-down outcome. The lever for those is the barrier's strictness: §10 permits a
reachable-member barrier, and harper-pro fails closed instead. That is a freshness decision and out
of scope here.

**Interactions.**

- **Incarnations.** The delegate epoch draws its numbers from the same durable counter as
  `homeIncarnation` but advances per database, only when that database's coordination moves; the
  node-wide counter still orders fencing tokens and still re-arms every database's home-side
  quarantine on any bump.
- **Generations.** A retire is generation-agnostic: the epochs it names are dead under every generation. A §4.3 drain that marked a retired grant outstanding loses nothing, since the grant is
  gone.
- **Partitions.** The retire is a statement a node makes about its own authority, after the fact it
  states holds locally, and the waits in (2) grant nothing. A partitioned node is not restarting, so
  neither applies to it.
- **Clock skew.** `quarantineMs` is a duration; the anchor in (3) is one process's monotonic clock.
- **Mixed versions.** Every field is optional and additive. An older home ignores `delegateEpoch` and
  an older member ignores the retire, so their grants keep their expiry; an older requester sends no tag,
  so its grants are never retired; an older home's `quarantine` carries neither new field, so a newer
  requester fails fast as before; and an older requester ignores both and fails fast. Routing and
  arbitration are unchanged, so the capability level is too.

**Considered, not taken.**

- **A clean-shutdown drain and marker**, above: the barrier bound decides every case it targets.
- **Hand the grant table and its lineage to the successor** — in memory across a worker handoff,
  durably across a process restart — instead of recalling. It would spare every key its post-restart
  barrier, and keep a restarted home's keys available while some other member is down whenever
  their lineage does not name it. That is the one member-down case anything here could improve, and
  it is real. The costs are a snapshot that must be exact and complete (a grant issued after it, or
  missing from it, is a second holder), a release that lands before the successor loads it being
  dropped (costing that key its lease), and, for a process restart, durable lock state on the
  shutdown path. Deferred to the §10 measurements, as the planned-restart refinement of this design.
- **Answer a recall for a token this node holds no state for with a release**, instead of tagging
  grants. No state is not no authority: a delegation this node's own clock expired (`tick`) is gone
  from its tables while a write it admitted can still sit in its commit hold (`retainForCommit`),
  which is the interval the home's skew outwaits. A release there lets the home re-grant inside it.
  The tag names the dead epoch, which is what the retire needs to know.
- **Retire by restart notice alone**, without tagging grants: the notice cannot tell a grant to the
  dead epoch from one the new epoch already took, so it either misses the dead one or clears the live
  one.
- **Retire below the node-wide incarnation**: a handoff of one database bumps it for all of them, so
  it would retire grants other databases' live owners still admit under (the W1/W2 case in (1)).
- **Delegate heartbeats.** A missed heartbeat cannot tell a crash from a partition, which is the one
  thing that would let a home re-grant early, so it shortens nothing a lease does not already bound.

**Request identity and the renewal drain (harper#2582, harper#3268), layered on the same messages.**

- `DelegationRequest.requestId` is monotonic per requesting thread and echoed on the reply. The home
  answers the request that minted its current grant, delivered again, with the _same_ token and the
  remaining lease, so the delegate's token and the home's never diverge — also while a contender's
  recall of that grant is in flight or confirmed: a delegate whose first delivery's reply went nowhere
  learns the token only from this answer, and hands it back. A request that no longer
  matches a grant is checked against a 1024-id sliding window per `(database, requester, delegate
epoch)`: an id already seen, or older than the window, is `stale` — never a fresh grant nobody is
  waiting for. The window admits an older unseen id, since ids are per thread and requests for
  different keys reorder freely, but not one older than the newest it admitted for the _same_ key:
  the requester waits only on its latest request for a key, so an older one is `stale` whether the
  grant it produced is still held, recalled to a contender, or released (harper#3788). `stale` is retryable (a merely reordered live request retries with a fresh id; a dead
  epoch's replay never retries) and ends 503. The requester discards a reply whose echo is not its
  outstanding request, handing back anything it granted. The window lives on the owner thread like the
  grants it protects; a replayed id from a _live_ epoch across a home's handoff is bounded by the
  transport's at-most-once delivery and, failing that, by the recall-and-release path. A malformed
  request id is refused like a malformed epoch. A same-node request tagged _below_ the grant's epoch
  is refused (`retired`) rather than renewed: it is a dead epoch's delayed request, and renewing would
  pull the grant's lifetime under its live holder's.
- The home renews in place only for the node that holds the key, so a recall naming a token _newer_
  than the one the delegate holds for that key is a recall of that delegation whose renewal reply is
  still in flight, or never came. The delegate drains it and surrenders it under the _recalled_ token
  — the one the home holds — and waits for the in-flight reply to be disposed of
  (`PendingRequest.settled`, created only when a recall needs it and resolved at every exit of the
  reply handling) before it confirms, so a recall never confirms ahead of the admissions a renewal
  inherits, and a lost renewal reply no longer leaves the key held to expiry (§5.2's residue). A drain
  (`quiesce`) clears `recallRetryAfterMono` before it recalls, so a drain inside a failed contention
  recall's backoff still sends. Neither touches the epoch: a retire expires a grant whatever its token.
- A reply the delegate stopped waiting on (`#releaseUnclaimedGrant`) that names a newer token than a
  delegation it holds for the key, in the same generation, is the home's in-place renewal of that
  delegation: the delegate's deadline never outlasts the home's, so the home's grant to it has been
  continuous. A live delegation takes the token over and is marked `releaseOnExpiry`, because the
  home started that renewal's lease after the delegation's deadline was anchored at its own send: on
  local expiry it surrenders (fence, then release with its lineage) instead of dropping silently,
  which would leave a later recall confirming with nothing released and the key refused until the
  home lease. A live delegation draining a recall records it as the token its surrender names. One
  already past its local deadline, recalled or not, proves no continuity (the token may be a fresh grant carrying another
  node's lineage), so it is collected as `tick` would and the token handed back with no lineage. An
  in-place renewal installed through `#acquire` clears the mark: its deadline is anchored afresh.
- A recall carries the grant's `delegateEpoch`. The delegate's unknown-token branch _fails_ a recall
  tagged below its own epoch — the token belongs to an exited epoch and was never held here — instead
  of confirming it; the home's `RECALL_RETRY_MS` retry stays in force until the retire frees the key.
  It is not a release (above, "Considered, not taken"): nothing is handed back, and the retire remains
  the only thing that frees a dead epoch's grant.
- A home whose map is withheld answers `generation` with `recovering: true` — it is still hearing from
  its peers after its restart — and the requester waits that out like a booting home; a map the home
  has already outgrown stays a terminal `generation`.
- Every member's answer to the restart probe and recall echoes the _member's_ own delegate epoch. The
  restarted home records each as that member's floor as the answers arrive, before its re-armed
  quarantine can let it grant, so a home whose owner thread was replaced rebuilds the floors that
  thread lost from the members themselves.

**Verification.** The real-node cases below live in harper-pro, which owns the transport they exercise:
`integrationTests/cluster/recordLockRestartAvailability.test.mjs` (rolling process and worker restarts,
holders never overlapping under concurrent locked increments, `kill -9`, a member down, a duplicated
request, a peer on the previous wire) and `recordLockRestart.test.mjs`. Unit, with independent clocks: retire frees a dead epoch's grant and leaves a
renewed one; a database handed off on one worker does not retire another database's grants on a live
worker; a request tagged below a retired floor is refused; repeated, reordered and lower notices are
no-ops; an untagged grant is never retired, and a malformed tag is rejected; two successive restarts;
a holder that outlives its home's restart stays the only holder until it releases; a peer down when
the restarting node asks keeps the timer, anchored at the epoch; a table built late in an epoch is not
re-quarantined; `recovering` is waited out and a long `quarantineMs` is not; an unreachable or
blackholed home is retried for the ride-through and no longer; the wait stops at the lease; throwing
or missing hooks keep today's behavior. Integration on two real nodes, RocksDB: requests already
pending and issued during a rolling worker restart and a rolling process restart succeed when
`min(timeout, lease)` outlasts the downtime, with changed PID and incarnation checked; `kill -9` of
one node, timed until its keys grant again; a key the killed node held grants to its peer once it is
back; holders never overlap and final committed values match a serial run; several databases, with
HTTP and replication-pool owners; old/new mixed requesters, homes and round members.

### 5. Exclusion

- **One arbiter.** Within a generation every node derives the same home from the same `homes[]`, and
  a digest mismatch stops a node acting rather than letting it derive a second ring (§4.1).
- **Across a generation change** — §4.3's drain.
- **Across a home restart** — §4.3's quarantine, which core enforces on its own process clock. The
  timing argument is sufficient here because a delegation's liveness never migrates to a new set of
  holders: it is one node, one bounded lease.
- **A delegate that loses contact** stops admitting when its delegation expires, enforced by the
  existing commit-time fence. The home may re-grant only after its own issue instant plus
  `durationMs + skew`, on the home's own monotonic clock.

#### 5.1 Fencing tokens are ordered, not just unique

A delegation's fencing token is `(generation, homeIncarnation, delegationCounter)`, compared
lexicographically. `homeIncarnation` is a **durably persisted monotonic counter**, carried on the home
map (§4.1) and incremented once per **coordination incarnation** — a process start _or_ a
coordinating-worker restart — not a random id, and not once per process. Coordinator state, the
delegation counter included, is per-thread: a replacement coordinating worker starts counting from
zero, so an incarnation that did not advance with it would let the new worker re-mint tokens its
predecessor already issued, and would leave §4.3's incarnation-bound quiescence acknowledgements
attesting to state that restart discarded. A random incarnation makes a
stale reply identifiable but not orderable, and a home that restarts and re-issues counter 1 after
having issued counter 50 would let a delayed counter-50 write defeat its successor. The token must
also survive key deletion and re-creation, which it does because it is scoped to the home and the
generation, not to the record.

#### 5.2 Lease transfer and local handle bounds

A home grants ten seconds and the reply arrives eleven seconds later; a receiver that starts its
clock at receipt overlaps the next delegate.

- The requester reads its monotonic clock at **send** (`t_send`) and sets its delegation deadline to
  `t_send + durationMs`. Never from receipt, never from `deadline − Date.now()`.
- A reply arriving after `t_send + durationMs − minUsefulMs` is **rejected**, not clamped: a
  delegation with no usable window is a retry, not a hold.
- Every message carries `(generation, homeIncarnation, delegationCounter, requestId)` and is bound to
  the authenticated replication origin. A reply that does not match the requester's current generation
  and its outstanding request is discarded; a validly authenticated node that the current generation
  does not name can neither obtain a delegation nor clear one. The `requestId` half is §4.5's request
  identity (harper#2582): the home answers a duplicate with the token it already issued and refuses a
  replay through a per-requester window, and the requester discards a reply whose echo is not its
  outstanding request. Core never hands back a grant while a live delegation for the key is
  held; a newer token for it is taken over instead (§4.5). The generation half: the map is re-read
  after the round and a grant minted under a superseded generation is handed back rather than installed.
- **Every local handle is bounded by `min(requested lease, delegation deadline)`** — including
  re-entrant acquisition and the `{hold: true}` upgrade. The branch's
  `upgradeToHold` already clamps to the granted round's deadline rather than extending it
  (`KeyLockHandle.upgradeToHold` in `resources/recordLock.ts`); that clamp is retargeted, and must not be dropped along with the
  round it currently reads.
- **Clock assumptions, stated rather than implied:** every deadline is compared only against readings
  of the _same_ node's `performance.now()`; no remote instant is ever compared against a local one,
  and every cross-node duration travels as a remaining-duration. `skew` covers bounded clock
  _rate_ divergence over one lease period, not offset. A process suspended past a deadline (VM pause,
  container freeze, long GC) resumes with its monotonic clock advanced and observes its own expiry —
  which is why expiry is checked at commit submission and not only on a timer.

### 6. Drain — recall must revoke capability, not just close the door

Two ways a "drained" delegate keeps usable authority, both found in review:

- It `save()`s inside an explicit transaction and `unlock()`s before commit; counting live handles
  reports zero while staged writes can still commit inside the lease.
- It holds a valid `{hold: true}` handle and has staged _nothing_; a recall that only closes new
  admission finds nothing to settle, emits the release, and the holder then writes through its
  still-unexpired handle (`RecordLockOptions.hold` in `resources/recordLock.ts`, the hold branch of `Table.save()`).

So recall is defined as four steps, in order:

1. **Close admission** for `K` under this delegation: no new handle, no re-entrant acquisition, no
   `hold` upgrade.
2. **Revoke** every outstanding handle's write capability synchronously — the same state an expired
   lease produces, so a subsequent write through it fails 409 at staging _and_ at commit submission.
   Calling `release()` is _not_ revocation: `isLeaseExpired()` vs `isExpired()` in `resources/recordLock.ts` deliberately distinguishes a
   handle handed back from a lapsed lease, and the `hasLeaseProtectedWrite` fence in `DatabaseTransaction.performCommit()` consults that
   predicate immediately before native submission — so revocation must set the lapsed state, and must
   also reach handles a staged write still holds after `unlock()` removed them from the transaction's
   lock registry. A grace window (`min(remaining delegation, recallGraceMs)`) before revocation is a
   fairness knob, not a safety one.
3. **Settle** every transaction that staged a write to `K` under this delegation — committed or
   aborted — including a native commit already submitted, whose completion the pre-submission fence
   does not prove. Settlement follows the **logical** transaction through retry and replay
   (`performCommit()`'s conflict-retry re-save and the open-iterator `replayTransaction` in `DatabaseTransaction.ts`); one native attempt completing is not settlement. The
   delegation therefore tracks _staged writes on K_, not live handles, and the release hook hangs off
   transaction settlement.
4. **Then** write the release (§7.1).

If settlement has not completed by the delegation deadline, no release is written and the successor
takes the recovery path (§7.2). A failed or rejected recall never fabricates a release (§8). Delegate
eviction obeys exactly the same rules: a delegate may drop a delegation early, but not while it holds
an active handle or an unsettled write.

**A recall that lands during the freshness barrier closes admission to later waiters, not to the one
the grant was requested for** (`PendingDelegation.lastAdmission`, harper-pro#438). A barrier takes at
least 1.5 round trips and a recall arrives within one contender poll (25 ms) plus a hop, so a delegate
that gave the grant up on recall would be replaced by a successor recalled the same way: a key whose
lineage names other nodes changes hands until its waiters reach their deadlines, with nobody admitted.
So the barrier runs on, its waiter is admitted once, and the recall then drains and releases as for any
held delegation. It answers only at the end, because `quiesce` reads the answer as "nothing here can
admit". `RECALLED_BARRIER_GRACE_MS` bounds the wait: a delegate that can never finish (a route excluding
the table, a dead stream from one origin) would otherwise block every other node for its whole lock
wait. `close()`, a restarted home's recall by incarnation and a recall that beat its grant reply stop
the barrier at once, because those grants must not admit.

### 7. Freshness

#### 7.1 Clean handoff: an inherited dependency set, not a version number

The prior Ricart–Agrawala branch got successor freshness free, because a grant rode the grantor's own
replication stream behind that grantor's data writes. Unicast delegation messages lose that, so it is
re-established explicitly.

After draining, the delegate writes a **`LOCK_RELEASE` control entry** to the table's transaction log
— the same non-`LOCAL_ONLY` control entry the branch already builds — carrying its inherited
**dependency set** `{(originNodeName → position)}`. The home merges the release's trusted author at
the release entry's own position, which is ordered behind that delegate's completed data writes and
cannot trail the stream cursor. Advancing every releasing holder is conservative when it made no
write, preserves transitivity without touching the commit hot path, and remains bounded by
`|members|`.

A scalar record version is **not** an applied-history fence, and neither is a single predecessor
position:

- `A` writes `K`; `B` acquires, never writes, releases; `C` has applied `B` but not `A`. A
  `B`-position check passes and `C` reads stale — so the set is **inherited**. B releases `{A:R_A}`;
  the home retains `{A:R_A, B:R_B}`, and C must satisfy both.
- Core breaks equal-`version` conflicts by node name (`precedesExistingVersion` in `resources/Table.ts`), so `C` can hold a
  _losing_ value at the same timestamp as the winner and pass a `version ≥ V` test. A version scalar
  therefore cannot be the fence even for the simple case.
- Receiving `B`'s later patch does not prove receipt of `A`'s earlier change to other fields, which
  is the same reason the set cannot be collapsed to its newest member.

> **The fence:** admit only when, for every `(origin → position)` in the set, this node has _applied
> and made visible_ that origin's stream to at least that position. Applied and visible, not received
> or queued.

Deletes and tombstones are writes and carry positions like any other. An origin whose stream has been
purged past the listed position, or is otherwise unsatisfiable, is a §7.2 recovery case — it must
fail closed, not silently pass.

#### 7.2 Recovery paths, and where the guarantee is explicitly weaker

The home holds the dependency set in memory, so a home restart, a generation change, or a delegate
crash with no clean release loses it. **Open against harper-pro:** whether a durable copy is
recoverable from the log within retention. If it is, that is a cheaper recovery than the barrier
below and should be preferred. The §4.3 restart recall (harper#3254) deliberately does not seed the
sets from the releases it provokes: a member writes its release before it answers, so a fast member's
release reaches the home while another member is still draining and nothing yet expects it, and a
seed installed when the round completes would never match it — the keys it targeted would silently
take the barrier anyway. Seeding needs its own ordering state and proof; until then every key whose
lineage the restart lost takes the barrier once.

Without it, the first grant for a key carries a recovery marker, and the acquirer must instead **drain its
inbound replication streams from every reachable member to the position each held at grant time**
before admitting. `ClusterLockTransport.establishLockFreshness()` owns this operation, prefers a
durable release when one remains available, and coalesces concurrent recovery snapshots across keys.

**The fence is a `lockBarrier` control entry (harper#2625).** Nothing else on the log can name "the
position each held at grant time": entries are appended in commit order, not key order (rocksdb-js
`docs/transaction-log.md`, "Reading The Transaction Log"), so any highest-key head is satisfied on a
receiver before an earlier-keyed, later-appended entry is applied; a receiver's own received tail is
zero after its restart while a reachable member still holds committed, undelivered writes; and a
marker the sender emits at end of stream races `transactionBroadcast`'s `setImmediate`-notified
queue, so a durable commit can be unobserved when it is emitted. The transport therefore asks each
reachable member to commit one — `writeLockBarrier(database, table, nonce)` resolves to the entry's
own log position — and drains that member's stream until it has applied that entry.

> **Invariant:** a barrier entry is appended after every transaction the writing node had committed
> when the barrier was requested, so a peer that has applied that origin's log through the barrier
> has applied all of them.

"Through the barrier" means the barrier entry itself — identified by its origin and position, and by
the nonce the requesting transport supplied, for the restart case where an origin reissues a clock
reading — has been applied,
not that some entry with a key at or past that position has: log keys are not in append order. And
"applied" is the receiver's contiguous applied-and-visible cursor for that origin, which must not
advance across an apply failure — core's replicated apply loop logs a terminal commit failure and
carries on to the next transaction (`resources/Table.ts`, the `beginTxn` backpressure point), so a
barrier can be present in a receiver's log while a transaction appended before it is absent. The
entry names no key and no token, replicates exactly as the release does (it is not `LOCAL_ONLY`;
being replicated is its whole purpose), and the coordinator ignores it on receipt. The transport is
also handed the wait remaining on the lock's deadline, so it can bound the drain to the lock that
asked instead of outliving it. **A recovery marker without a barrier fails closed:** a member that
cannot produce one, or a transport without the operation, leaves the drain with no fence, and
`lock()` rejects with the retryable 503 below rather than admit on a weaker one.

That barrier is the strongest condition available without synchronous replication, and it is
explicitly weaker in two ways that must be documented rather than implied: an unreachable member's
committed writes may not be visible, and a predecessor's native commit submitted before expiry can
settle _after_ the barrier was measured. It is also not cheap — see §10.

**Fail-closed is a fallback, not a fix, and the note must not claim otherwise.** If the barrier
cannot be established, `lock()` rejects with the retryable 503 the branch already uses. But a barrier
that _succeeds_ still admits the forbidden history: `A` commits `K=1`, becomes unreachable before
replication, every reachable member's position is satisfied, and `B` is admitted and reads `K=0`.
Rejecting on failure does not detect that, because nothing failed. Meeting §2 strictly in recovery
mode requires **recoverable commit evidence** — locked writes replicated to a quorum before the
critical section is considered settled — which is the third arm of the §7.3 decision, not a free
default.

#### 7.3 The crashed writer: LWW is not enough, and fencing is not free

> **Decided: (b) exclusion-only.** (a) and (c) are not built; harper#2540 stamps a successor above the
> state it was admitted on rather than fencing. §10 carries the normative contract and the reasoning;
> the analysis below is what those arms would have to build.

The earlier claim — that a crashed holder's unreplicated write is stamped older and dropped by
last-write-wins — does not hold. If `A`'s clock runs ahead, `A` writes under a valid delegation and
becomes unreachable, and `B` later acquires and commits, `A`'s delayed write can carry the greater
timestamp and overwrite `B`. Monotonic lease expiry orders admissions, not timestamps.

Fencing generations fix it, but the comparison rule has to be **total**, and the obvious pairwise rule
is not. "Generation for locked writes, timestamp otherwise" cycles: locked `A(g1,t30)`, locked
`B(g2,t10)`, ordinary `U(t20)` gives `B > A`, `A > U`, `U > B`, and arrival order decides. The two
coherent options:

- **(a) Fenced.** Every write carries a fencing generation (0 when unlocked) and conflict resolution
  is `(generation, timestamp, origin)` lexicographic. Total, no cycle. The costs are real and larger
  than one comparator:
  - It changes `_writeUpdate`'s resolution rule for _all_ writes and adds a field to the record
    contract, so it is a stored-format and older-binary compatibility decision, not just a protocol
    one — including what happens if the feature is disabled after fenced records exist.
  - It **reverses the documented Phase 0 relationship with ordinary writes** (the "Phase 0 contract" above): an
    ordinary update landing after a fenced value would permanently lose, regardless of age.
  - Older writes currently enter resequencing and merge logic (the out-of-order branch of `_writeUpdate`), and deletes take a
    separate path (`_writeDelete`), so a generation must be honored by patches and deletes too.
  - A generation alone has no **rejection floor** that survives tombstone cleanup: generation 1 puts,
    generation 2 deletes, the tombstone is reclaimed, and a delayed generation-1 put resurrects the
    record on that replica. Fenced mode therefore also owes a retained floor across tombstone
    reclamation, snapshot copy, restore and replay.
- **(b) Exclusion-only.** No fencing token in conflict resolution. `lock()` promises exclusion of
  concurrent _admission_; conflict resolution stays last-write-wins, and the crashed-clock-ahead
  overwrite is a documented limitation, as is the §7.2 late-settling commit.
- **(c) Quorum-confirmed locked writes.** Orthogonal to (a)/(b), and the arm that addresses §2's
  freshness invariant in recovery mode: a locked write is not considered settled until replicated to
  a majority. Write confirmation alone is not sufficient — intersection needs the read side too, and
  §7.2's barrier has no quorum floor — so this arm is **two** changes: confirm the write to a
  majority, _and_ make the barrier require a majority and fail closed below it.
  `X-Replicate-To;confirm=M` (`server/REST.ts`) is the nearest existing mechanism, but it is
  super-user-gated and entangled with residency (§10), so this arm cannot just expose it. It costs
  latency on
  every locked write. Even with both halves it does **not** restore §2 as written: the late-settling
  commit had not settled when the barrier ran, so that route needs the commit _fenced_, which is arm
  (a)'s job. §2 as written needs (a) and (c) together.

The choice is wider than "fenced or not": it settles the _freshness and settlement_ guarantee as well
as conflict ordering. §10 records why (b) was taken and states the resulting contract.

One limit is outside all three answers: an expired holder can resume work _outside_ Harper while its
successor runs. `lock()` promises exclusion of valid lock admissions inside Harper; arbitrary
external effects need idempotency or fencing at that system.

### 8. Failure containment and bounded state

- A recall that meets a rejected send, a disconnected peer, a dropped table, a failed release commit,
  a throwing settlement callback or shutdown must **settle its callers and keep admission closed**.
  An escaping rejection can take the process down; swallowing it and granting onward violates §7. A
  failed handoff enters the expiry path and never fabricates a release. These need executable
  contracts — injected synchronous throws and rejections at each of those points — not prose.
- **Aggregate caps, not just per-key.** The branch's per-key and per-table caps exist to bound what a
  broadcast round accumulates and are removed with it; a scan locking millions of distinct keys would
  otherwise retain millions of delegations, waiters and timers. Bound outstanding delegations per
  database and per requester, bound expiration work per tick, and cancel waiters. Eviction is
  asymmetric, and the asymmetry is the safety rule: a **delegate** may drop a delegation early
  (subject to §6), a **home** may never forget one before its expiry, so its eviction structure
  retains `(key → until)` for expired-but-uncollected entries.
- **Dependency-set retention is a separate lifetime from delegation expiry.** A home that has evicted
  a key's dependency set cannot distinguish it from a key never delegated at all, and would take the
  §7.2 barrier on both — so a workload cycling through more keys than the cap pays the recovery cost
  during _normal_ operation, not only after a restart. The home therefore keeps a compact
  ever-delegated-in-this-generation filter (add-only, so it has no false negatives): outside it, a key has
  no predecessor and needs no barrier; inside it with the set evicted, the barrier is required. Retain
  dependency sets beyond clean grant removal, and size the filter as part of the cap budget. A grant
  that expires without its exact clean release invalidates any predecessor set for that key and
  forces recovery; retaining it would omit the expired holder from the next fence.
- Ordinary writes keep their existing ungated path, with no exception: exclusion-only (§7.3) adds
  nothing to a write that was not made under a lock, and delegation bookkeeping lives only on lock
  paths. This is the property the fenced arm would have given up, and it is the main reason it was not
  taken. The requirement on a cached-delegation hit is **zero additional protocol allocation**, not an
  allocation-free `lock()`: Phase 0 itself allocates a handle and a promise, and that is the baseline.
  The implementation does not meet that requirement yet — it allocates an admission record per
  `lock()`. What those records **retain** is bounded, and the bound must be stated exactly rather than
  flatteringly: an admission survives its own `unlock()` on purpose, because the write it staged can
  still commit and the revoker has to stay reachable until the handle's lease runs out (§6 step 2). So
  retention is `lock rate × lease`, which is the floor any correct implementation pays — not a bound
  independent of the lock rate. What the sweep fixes is a different failure: admissions are swept once
  the map has outgrown the live set the previous sweep measured, so mixed lease lengths cannot hide an
  expired admission behind a longer-lived one for the length of _its_ lease. Getting below `rate ×
lease` means carrying the revoker on the Phase 0 handle that already exists instead of allocating a
  second record, which is the redesign §10's measurement gate is meant to justify.
- Home-map membership and message role are authenticated and authorized **before** state is
  allocated, so a malformed payload, a superseded generation or cap exhaustion cannot be used to
  accumulate state. A request from a node the current generation does not name is refused before any
  grant, waiter or timer is allocated. Dependency-set and key payload sizes are bounded before
  allocation. Trusted origin identity stays the transport's responsibility, as it already is
  (`DelegationRequest.requester` in `resources/recordLockCoordinator.ts`). There are no configuration certificates to validate,
  because there is no election — the map's digest is agreed once, out of band, before the feature is
  enabled (§4.1).

### 9. Approaches considered

| Axis                | Candidate                                                                                                                                                                                                                                                                                                                                              | Why not chosen                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Different layer** | Put arbitration entirely in harper-pro's replication layer, or behind an embedded/external Raft group that owns the lock table.                                                                                                                                                                                                                        | The disqualifier for a full replicated lock table is specific, not "bigger": **replicating per-key ownership puts durable, majority-acknowledged work on every acquisition**, which is exactly what volatile delegations remove and what §10's amortization depends on. It would also still need §7's fence, because it is off-stream. The consensus objection is now clean rather than hypocritical: this design runs no election of its own, at any rate, so "adds consensus" is an argument it is entitled to make. If Harper later wants consensus for membership, shard maps and schema changes, §4's map is the piece to replace with it — and the replacement would be invisible to §§5–8.                                                                                                                                                                                                                                                                                                                                                           |
| **Deeper cause**    | Do not hand out locks at all: make the conflicting operation a conditional/compare-and-swap write evaluated by one authority (the residency owner).                                                                                                                                                                                                    | Covers only retryable single-record read-modify-write. `lock()` exists in harper#483 for a caller holding the lock across arbitrary application work, including calls to other systems, which no CAS expresses. It also does not remove the authority problem: an independent local CAS against asynchronously replicated copies is not cluster-wide exclusion. Worth having _as well_.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| **Do less**         | Keep Ricart–Agrawala and accept the availability limit: it was implemented, tested, and gated off by `replication.recordLocks`.                                                                                                                                                                                                                        | The limit is the feature's value, not a rollout caveat: a lock any single unreachable peer disables is not usable for the correctness-critical work `lock()` exists for. Cost points the same way — 13 durable commits and 143 frame deliveries per lock at `P=12`, per key, with no amortization for a node locking the same record repeatedly.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| **Do more**         | Durable membership epochs: agree `members[]` by single-decree consensus over a majority, with acceptor state persisted before acknowledgement, so an unreachable node is rehomed automatically. **This note's own design through round 6.**                                                                                                            | Rejected 2026-09-13. What it buys over the chosen map is exactly one thing: **unattended rehoming**. What it costs is a durable consensus subsystem in harper-pro — persisted promises and accepted values, ballots, renewal leases as the liveness signal, acceptor-side retirement reservations, transitive activation protection, and a conservative restart quarantine to reconstruct reservations a crash lost. All of that exists to _infer_ whether an unreachable node is briefly down or permanently gone. An operator already knows, and can say so in one published generation. The judgement is not that consensus is too hard; it is that **this particular decision has an authority who can simply state it**, so inferring it is unpaid complexity.                                                                                                                                                                                                                                                                                         |
| **Do more (2)**     | A centrally **leased** operator map: the same published generations, but nodes hold short-lived authenticated capabilities for the current one and must renew them from the control plane. The operator stops renewing `g`, waits capability expiry plus the maximum delegation interval, then activates `g+1`. Raised by the round-8 planning review. | **Overruled, with a concrete disqualifier: it makes every node's ability to lock depend on continuously reaching the control plane.** A control-plane outage longer than the capability lease stops record locking on every node in the cluster, including nodes that are healthy and agree with each other — a strictly larger availability dependency than the transition it replaces, and one that is paid continuously rather than at reconfiguration time. It also reintroduces the renewal lease and the clock-rate bound this revision exists to delete, and it does not remove the operator from the loop: the capability issuer must still decide to stop renewing. What it does buy is real: it fences a partitioned old generation mechanically. **Round 10 showed that half can be had without the dependency** — §4.3's one-shot durable activation record, which is issued once per reconfiguration rather than renewed, so steady-state locking never contacts the control plane. That was adopted; only the continuous renewal is rejected. |
| **Adjacent**        | Derive the map from `server.shards`, which already maps shard id → node list and already routes residency reads.                                                                                                                                                                                                                                       | A shard map is a **residency** directive — it says where records live. Making it the lock-home map couples arbitration to data placement and requires sharding configuration, which one customer uses. The chosen map is a separate, purpose-built `recordLockHomes` generation, so a cluster adopts record locks without adopting sharding. Where sharding _is_ configured a shard map may be published as the home set, but only if it already names every node that locks: §4.1's rule binds, so a shard map covering a subset of the cluster would leave the omitted nodes unable to lock at all.                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| **Chosen**          | Operator-agreed immutable home map + rendezvous homes + volatile per-record delegations, local Phase 0 locks underneath.                                                                                                                                                                                                                               | No agreement protocol runs at any rate: the only agreed state is published out of band and checked by digest. A single arbiter per key removes the contention protocol entirely; a monotonic generation is what makes §5.1's fencing token orderable; repeated locking by one node costs zero cluster messages. The price is stated in §4.2 and is the whole of the tradeoff: **an unavailable home's keys stay unavailable until an operator acts.**                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |

**Quorum-granted bounded delegations** (each voter reserves `K`; `floor(n/2)+1` wins; a preferred
proposer to damp contention) also amortize local locks, and is the closest rejected alternative. The
restart argument against it that appeared earlier in this thread was wrong and is withdrawn: a voter
_can_ forget per-key reservations after outliving every pre-crash vote, given an unexpired
intersecting quorum. The facts that decide against it are cost and complexity, both concrete: quorum
fan-out on every delegation acquisition **and renewal**, where a single home pays two unicast
messages and no renewal fan-out; and a retained contention-arbitration protocol between competing
claimants, which the single-arbiter design deletes rather than simplifies. What it buys is avoiding
§4.3's operator-sequenced transition and restart quarantine. For a lock whose stated goal is
per-record throughput, that trade goes the other way.

### 10. Cost, and the guarantee decision

Per uncontended acquisition, `P` participants, `d` = locks served under one delegation:

|                                                                                           | durable commits | frame deliveries                         | latency                              | one node down                                                      |
| ----------------------------------------------------------------------------------------- | --------------- | ---------------------------------------- | ------------------------------------ | ------------------------------------------------------------------ |
| Ricart–Agrawala (removed)                                                                 | `P+1`           | `P²−1`                                   | slowest participant                  | **all** cluster locks block                                        |
| This design, first lock on a key                                                          | 0               | 2 unicast                                | 1 RTT to the home, 0 if local        | that node's ring share only, until an operator republishes the map |
| This design, handoff to another node                                                      | 1 (release)     | `P−1` + 3 unicast                        | 2 RTT                                | —                                                                  |
| This design, steady state                                                                 | 0               | 0                                        | local key lock                       | —                                                                  |
| **Recovery path (§7.2)** — first access per key after a home restart or generation change | 0               | position query to every reachable member | **1 RTT + replication-backlog wait** | —                                                                  |

The recovery row is the one that can dominate and it is not amortized: a scan touching many distinct
cold keys after a recovery pays it per key. Barriers must be shared or batched across keys without
weakening their ordering, and the cost measured rather than assumed. Steady-state cost is also
bounded below by **re-acquisition when a delegation lapses without contention**, so `durationMs` and
the re-acquisition rate are as load-bearing as the handoff rate.

**No measurement exists yet on a real cluster** — not a round's latency, not audit growth, not the
current `lock()` rate; harper-pro's loopback three-node bench (`replication/RECORD_LOCK_COST_BASELINE.md`,
`RECORD_LOCK_COST_DELEGATIONS.md`) is the only data. harper-pro#822 already carries an enablement gate; producing these numbers is
this design's first deliverable, before the protocol change lands. Everything above is a message
count, not a benchmark. The gate needs: acquisition latency distribution; delegation re-acquisition
rate at candidate `durationMs`; the §4.3 restart quarantine's observed effect on lock availability;
hot-key handoff throughput; **cold-key throughput
and backlog sensitivity on the recovery path**; allocation rate on the cached-delegation path; cap
saturation behavior; and throughput with the feature _disabled_, to prove the ungated write path is
untouched.

**The guarantee decision — §7.3.** What `lock()` promises, on two independent axes:

|                       | conflict ordering                 | recovery-mode freshness                                                                                 | cost                                                                                                              |
| --------------------- | --------------------------------- | ------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| **Exclusion-only** ✅ | LWW unchanged                     | narrowed: §2's freshness is not promised on the recovery path                                           | none beyond the protocol                                                                                          |
| **Fenced**            | `(generation, timestamp, origin)` | still narrowed                                                                                          | record-contract + stored-format change, reverses the Phase 0 contract, owes a tombstone-surviving rejection floor |
| **Quorum-confirmed**  | either of the above               | closes the crashed/unreachable routes, not the late-settling one; §2 as written needs this _and_ fenced | latency on every locked write                                                                                     |

**Exclusion-only is chosen.** The other two arms are not built. harper#2540 took a narrower step
instead: a floor bump at admission, with no field, format or conflict-resolution change, which closes
limitation (1) wherever the predecessor's write was visible to the successor's admission.

Why the two arms were not taken now: fenced mode's cost is misplaced — it changes conflict resolution for _every_ write in the database,
including in deployments that never call `lock()`, and it inverts a rule Phase 0 documented and
shipped — in exchange for a predecessor whose write outranks its successor's. Quorum confirmation
costs a replication round trip on every locked write. Neither should sit on the critical path of a
feature that has not yet been measured.

> **The contract, and the text the API documentation owes.** `lock()` guarantees that at most one
> node **admits** a critical section for a key at a time. It further guarantees that a node admitted
> after another node released cleanly has already applied that node's committed writes to the key —
> but **only while the key's home still holds the dependency set from that release**. A home restart,
> a generation change, or cap eviction (§7.2, §8) loses it and routes the successor to the recovery
> barrier instead, which is limitation (2) below: so (2) is reachable after a perfectly clean release,
> not only after a failure. It does **not** guarantee either of the following, and neither of them
> needs a crash:
>
> 1. **A predecessor's write can outrank its successor's under last-write-wins.** LWW compares the
>    transaction timestamp assigned when the write was _staged_ (`_writeUpdate`'s `precedesExistingVersion(txnTime, …)`), and lease
>    expiry orders admissions, not timestamps. **`lock()` changes nothing about storage conflict resolution**
>    — once a locked write is staged to commit, it and an unlocked write resolve identically, by timestamp, per field, with CRDT
>    ops folded and the surviving shape depending on both writes' shapes and on whether auditing is
>    on — so whatever the pair would have done to the record without a lock is what they do with one,
>    silently and with no error raised. The contract must not
>    restate the resolution rules: they live in `Table.ts` / `crdt.ts` and are not `lock()`'s to
>    promise. What `lock()` does add (harper#2540) is a floor: an admitted holder's writes are stamped
>    above the version it reloaded, a tombstone's included, and above the predecessor log positions its
>    admission waited for. So a predecessor write that was committed and visible at admission — a
>    clock-skewed peer's, or one stamped ahead on purpose by a caller's future `context.timestamp` —
>    no longer outranks the holder's own writes. The silent route that remains is **(1a) clock skew, write
>    in flight** — the predecessor's clock ran ahead of its successor's, and its write is still in flight
>    when the successor writes, so no admission saw it. **(1b) a holder whose own clock cannot move**
>    instead fails closed: an explicit transaction that already reserved its log key, or staged an
>    unlocked write before `lock()`, keeps its clock; state beyond `storage.maxLockClockSkew` rejects
>    admission; and any lock write (scoped or held, including disjoint-field patches and commutative ops)
>    saved in an explicit transaction whose clock is already fixed below the lock's required floor is
>    refused with a 409 ([harper#2712](https://github.com/HarperFast/harper/issues/2712)), unless it stores nothing: a tracked write whose captured
>    changes collapse to no patch (`stagesWriteChange`), so a read-only lock still commits. To avoid the 409, take the lock first or save the held record in its own transaction.
> 2. **Successor freshness is not promised on the recovery path.** The §7.2 barrier drains streams
>    from every _reachable_ member, so a write the predecessor committed and did not replicate is
>    invisible to it: the barrier succeeds and the successor reads a stale value. Three routes in, and
>    only the first is a crash — the predecessor crashed; the predecessor is unreachable; or the
>    predecessor passed the pre-commit expiry fence, submitted its native commit, and that commit
>    settles _after_ the barrier was measured. The third needs no failure beyond a commit slower than
>    the remaining lease. **Two damaged effects on the one record, not two records:** the predecessor's
>    committed transaction is not reflected in the result, _and_ the successor's own write is computed
>    from the stale value it read — stored balance 150, successor reads 100 and writes 80, so what
>    survives is wrong on its own terms and not merely stale. That is exactly the
>    read-then-conditionally-write the lock exists for.
>
> **§2's exclusion invariant is wider than what (1) and (2) leave.** It requires a successor to
> exclude every predecessor capability that can still admit _or commit_; what ships excludes
> admission, and the commit half holds up to the pre-submission expiry fence
> (the `hasLeaseProtectedWrite` fence in `DatabaseTransaction.performCommit()`) plus, on the local
> node and for clean recall drain, `KeyLockHandle`'s per-handle commit hold (`retainForCommit()` /
> `releaseCommitHold()`, harper#3236) up to `commitConflictBudget()` — a native commit that clears the
> pre-submission fence and settles past `commitConflictBudget()` (or after the home's own monotonic
> delegation lease expires on a peer) is limitation (2)'s third route.
>
> **There is no caller-side mitigation for (2) — the obvious candidate is unreachable and, where it
> is reachable, makes things worse.** `X-Replicate-To` / `confirm=` is super-user only — `server/REST.ts`
> answers 403 to anyone else ([replication directives](DESIGN.md#replication-directives-are-super-user-only-gated-where-they-enter)). And where it is
> legitimately available it is a **residency** directive before it is a
> confirmation knob: absent a `getResidencyById` function, which short-circuits ahead of it
> (`getResidency` in `resources/Table.ts`), a numeric value sets residency to `[self, ...N nodes]` and truncates
> existing residency on update, while `*` leaves `replicateTo` undefined and falls back to
> the database's configured `replication.replicateTo` count (`replicateToCount`) — neither of which is
> guaranteed to be the whole cluster. In a twelve-node cluster configured `replicateTo: 3`, either
> form leaves the record on four nodes, and a successor's barrier over the other eight reachable
> members satisfies without any of them ever having held the locked write. That is the opposite of
> what the barrier needs.
>
> Even with residency genuinely cluster-wide, confirmation **narrows (2) and closes none of its three
> routes**. For the crashed and unreachable routes it helps only when the confirming and reachable
> sets intersect — `M + reachable > |cluster|` — and §7.2's barrier has no read-quorum floor, because
> it deliberately tolerates unreachable members; forcing that intersection costs any single down node
> blocking every locked write, and `M` is a literal that silently under-confirms after a scale-out.
> **For the third route it does nothing at all**: the predecessor's commit had not settled when the
> barrier was measured, so no confirmation level makes a barrier taken at `T` observe a commit that
> replicates at `T+δ`. Closing (2) needs the barrier to require a majority and fail closed below it,
> _and_ the late-settling commit to be fenced rather than confirmed — which is why harper#2540's
> quorum-confirmed arm is not a one-line header change and needs the fenced arm with it.

**Limitation (1a) and limitation (2) ship silent, and that is a choice worth recording rather than a consequence.** A
caller whose locked write loses gets a 200, no log line and no counter, so nothing distinguishes it
from correct behavior. Making it observable is cheap and confined to the lock path — the handle
already carries its floor and the commit path already fences per write on `write.lockHandle`
(the `hasLeaseProtectedWrite` fence in `DatabaseTransaction.performCommit()`), so a lock-path-only check that a staged version exceeds
wall-clock, and a counter when a barrier admits with no dependency set, cost nothing on ungated
writes. It is not in scope here because it is detection rather than guarantee, but it belongs in
harper#2541 rather than nowhere.

Nothing above may be softened into "rare" or "best-effort" in the API docs, and neither limitation
may be described as crash-only or as unreachable on a clean handoff: a documented narrowing is what
makes exclusion-only an honest answer rather than an unstated hole, and a narrowing stated more
narrowly than it is is the same hole with a paragraph in front of it.

### 11. What survives from harper#2498

Unchanged and reused:

- `resources/recordLock.ts` — the Phase 0 primitives, the `scope` option, the monotonic lease
  deadline, the contained release hook.
- The commit-time lease fence in `Table.ts` / `DatabaseTransaction.ts`. It moves from a per-round
  lease to a delegation lease with no change to the mechanism; §6 adds revocation and settlement
  tracking on top of it rather than replacing it.
- `lock()` integration: coalescing of concurrent calls on one key, `scope: 'node'` semantics,
  fail-closed behavior with no transport, synchronous `unlock()`, the `LockUnavailableError` / 423 /
  409 contract.
- The `LOCK_RELEASE` control entry end to end — the nibble, the private `Packr`, `recordId: null`
  and the key in the payload (the audit dedup collision at `ts_R` documented in `DESIGN.md` applies
  identically), the receive routing off the record path, and the filters on every surface that
  reports audit entries as record activity.
- `ClusterLockTransport` as the boundary, the per-database registry, fail-closed membership
  validation, and `ownsCoordination()` thread ownership.
- harper-pro#822's topology work: participant derivation from the replication group, per-database
  coordination ownership, the `replication.recordLocks` switch, `cluster_status.recordLocks`.

**Three defects inherited with that substrate.** A cross-model review of the branch at `b26d5e22`
found them in code this note keeps rather than in the arbitration rule it deletes, so they did not go
away on their own. **All three are fixed on this branch** as part of landing the replacement; they are
recorded here because the reasoning is the design's, not the fix's:

- **Transport replacement does not fence live authority** (`registerClusterLockTransport`, now fenced). Re-registering
  a transport — a component reload is enough — closes the current coordinator and installs an empty
  one. `close()` clears coordinator state but does not invalidate handles already handed out, and a
  handle checks only its own release and lease fields. The successor coordinator can then grant the
  same key immediately, with no lease time elapsed. Under §5 the equivalent transition is a home
  restart, and §5's answer applies here too: the replacement must either carry live authority across
  the swap or fence and settle every outstanding handle before it may grant. Unregister/re-register
  and transport-object replacement both need coverage.
- **The direct receive callback has no containment** (`deliverLockControlEntry`, now contained). The
  resolver calls `Table.lockCoordinator`, which throws `LockUnavailableError` when the node name is
  unusable, and that throw happens before `applyEntry()`'s own containment can catch it, so it
  escapes `deliverLockControlEntry()`. The source-subscription sink already handles this
  (in `resources/Table.ts`); the direct callback must too. This is §8's rule — a receive boundary
  settles its callers and keeps admission closed — applied to a path that exists today.
- **The commit fence scanned every write on every commit** (now gated on `hasLeaseProtectedWrite`).
  The loop runs on ordinary transactions in core-only deployments that never register a transport, so
  a bulk transaction with 100,000 plain writes pays 100,000 property checks before submission. §8
  requires ordinary writes to keep their existing ungated path, so the transaction must track whether
  it holds any lease-protected write and skip the pass when it does not — while still fencing a
  released-but-staged locked write, which is the case the loop exists for.

Removed — **done on this branch**:

- The Ricart–Agrawala state machine — `LOCK_REQUEST`/`LOCK_GRANT` nibbles, per-peer round tracking,
  deferral queues, `(tsR, nodeName)` ordering, synthesized grants, withdraw-on-timeout, and
  `agreedDown` DOWN-exclusion. Nibbles 9 and 10 are retired rather than migrated; 9 has since been
  taken by eviction on `main`, so a migration was never available.

Added — **core's half is done on this branch**:

- The home ring (§4.4), the delegation table, recall-and-drain (§6), ordered fencing tokens (§5.1)
  and §8's aggregate caps, in `resources/recordLockCoordinator.ts`.
- The transport interface core needs from harper-pro: `homeMap(database)`,
  `requestDelegation(...)`, `recallDelegation(...)`, and `establishLockFreshness(...)`, plus the
  inbound handlers core exposes so a transport can route a peer's request, recall, or positioned
  release to the right coordinator.

Added — **harper-pro's delegation server, on harper-pro#822**:

- The wire: `record_lock_delegate` and `record_lock_recall` as registered operations over the
  replication connections that already exist, in `replication/recordLockRpc.ts`. A request prefers
  the live outbound subscription session — whose inbound end already lands on the home's coordinating
  worker — and falls back to `sendOperationToNode`. The requester's identity is the authenticated
  node principal of the connection, never a payload field, so a `super_user` human cannot mint or
  clear a delegation. An operation accepted on a non-owner thread relays through main to the owner
  worker under a bound, and a relay that times out answers `not-home`, never a grant.
- The `ClusterLockTransport` implementation, capability level 4 (`RECORD_LOCKS_CAPABILITY`) and the enablement gate, in
  `replication/recordLockTransport.ts` and `replication/protocolCapabilities.ts`.

Shipped in harper-pro#822 and harper-pro#865:

- **The operator-agreed home map (§4)** behind `transport.homeMap(database)`: an operator-staged,
  explicitly activated `recordLockHomes` generation with a peer digest check
  (`replication/recordLockHomes.ts`, `RECORD_LOCK_HOMES_DESIGN.md`). harper-pro#825 still carries its
  earlier "durable membership epoch" title, though this is the scope that shipped.
- **`homeIncarnation` advanced per coordination incarnation, not per process** (§5.1), durable and
  monotonic in this node's `hdb_nodes` row (`recordLockIncarnation`,
  `replication/recordLockTransport.ts`). It matters because coordinator state is per-thread: a
  replacement coordinating worker restarts the delegation counter at zero, so an incarnation that
  only advanced per process would let it re-mint tokens its predecessor issued, and a delayed
  release carrying one of those tokens would clear a live grant.
- **The transport registered on every worker thread that can serve a `lock()`** (harper-pro#865, for
  harper-pro#852). The transport registers from the replication built-in's `start()`, and a built-in
  is a trusted plugin that `placedOnThisThread` loads on **every** http worker, dedicated
  application workers (harper#2524) included — so every serving thread latches
  `clusterRequiredDatabases` and fails closed rather than taking the Phase 0 lock alone. The
  `ownsCoordination()` 503 is no longer the path a non-owner takes: instead of answering 503 it
  **relays** the acquire (and the matching release) to the coordinating worker over the worker port
  mesh, installing the granted admission locally as a remote admission whose handle a recall on the
  owner fences before the delegation release is written. A `lock()` therefore succeeds uniformly on
  every http worker at `threads.count > 1`.

Still owed by harper-pro:

- **A received `lockRelease` routed to the thread that owns coordination.** Core's log-delivery sink
  runs wherever `subscribeOnThisThread(applicationWorkerIndex())` is true, which since harper#2524's
  dedicated application workers is _routinely_ a different thread from the coordinating one — so this
  is now the expected shape, not an edge case. `applyEntry` drops an entry it receives off the owner
  thread (it counts and warns, it cannot forward), and the home then holds its grant until
  `DELEGATION_LEASE_MS + skew` even though the delegate stopped admitting cleanly. Relaying it is the
  same obligation the delegation RPC already carries.

#### Protocol version and mixed deployments

The existing `recordLocks` capability does not distinguish Ricart–Agrawala from delegations, and a
cluster running both would have two independent arbiters for one key. The capability is therefore
**versioned**, the versions are mutually exclusive, and a node advertises exactly one. Since RA never
shipped enabled, nibbles 9/10 are retired rather than migrated, and the `LOCK_RELEASE` payload —
historically a fixed five-field tuple `[key, requester, generation, homeIncarnation, counter]` — is
now `[1, key, requester, generation, homeIncarnation, counter, dependencies]`. The decoder accepts
the historical tuple as unknown lineage (therefore recovery), ignores unknown future versions, and
still requires an exact fencing-token match before any release can clear a live grant. harper-pro
advertises a new mutually exclusive capability level for this wire/API contract
(`RECORD_LOCKS_CAPABILITY` = 4). The barrier
entry (§7.2; nibble 13, payload `[1, nonce]`) rides the same capability: a receiver that predates it
resolves the nibble to no entry type at all and the replication sink treats it as an unknown
operation, so such a peer must not be sent one — and a recovery drain that reaches a member which
cannot produce a barrier has no fence and fails closed.

**Merging the substrate was gated on removing RA:** harper#2498 merged with no RA arbitration reachable.

### 12. Verification route

- **Unit**, coordinator as a pure state machine with **independent per-node clocks** rather than one
  shared fake clock, which cannot express §5.2 (`recordLockCoordinator.test.js` "independent clocks"): delayed grant reply rejected; renewal/restart overlap; recall against a live
  handle that staged nothing (§6); recall against an unlocked-but-staged write; transitive freshness
  including the equal-timestamp and dependent-patch cases (§7.1); fencing-token ordering across a home
  restart (§5.1); and the negative cases — grant inside the §4.3 restart quarantine, a request naming
  a superseded generation, a grant minted under a generation superseded across the round, a request
  from a node the current generation does not name, admit before the dependency set is satisfied,
  admit with an unsatisfiable set.
- **Integration, multi-process**, with independent message/apply/commit delays: exclusion and
  handoff; **a node down and locks still acquired on the majority side**, with a bounded recovery
  time — the case Ricart–Agrawala cannot pass, and the reason for the change; minority side stops;
  home crash → operator publishes a new generation → keys re-homed, with the §4.3 drain observed;
  home restart after a _clean_ release (the §7.2 set-loss path); delegate crash → expiry → successor;
  native commit delayed past expiry; a generation change that _replaces_ a node rather than removing
  one; a node holding a superseded generation refused rather than served; mixed protocol versions
  refuse to interoperate; feature disabled
  is byte-for-byte the current write path. Counter tests assert observed read/write histories, not
  only final totals, and snapshot-free reload must still work after the applied-history fence
  (`#reloadLocked`). Under exclusion-only there is no fenced-mode suite to add here; the stale
  writes, patches and deletes against successor records and reclaimed tombstones belong to
  the fenced arm if it is ever taken. What this suite **must** assert instead is the documented
  narrowing itself, as expected outcomes rather than test failures. Two schedules, and both must
  assert the observed value rather than only that no error was raised:
  - **A predecessor's write outranking its successor's**, over a _clean_ handoff with no skew: a
    caller-supplied future `context.timestamp` on the predecessor, and a successor whose explicit
    transaction clock was frozen before `lock()` (§10 (1b)). Without the frozen clock harper#2540's
    floor makes the successor win, which is the other half to assert.
    Assert what `lock()` failed to prevent, not a storage disposition: that the committed record
    differs from what a serialized execution of the two critical sections would have produced, and
    that no error reached either caller. Choose a fixture where the two writes overlap on a plain
    field, so the assertion holds under any conflict-resolution change — pinning exact post-resolution
    values would tie this suite to `Table.ts`/`crdt.ts` behavior that is not `lock()`'s to promise.
  - **A barrier that succeeds while a predecessor's unreplicated write is invisible**, including the
    no-crash route where the predecessor's native commit settles after the barrier was measured.
    Assert both damaged effects on the one record, again over an overlapping plain field: the
    predecessor's transaction not reflected in the committed result, and the successor's own write
    computed from the stale value it read.
- Failure injection as an executable contract, not prose: synchronous throws and rejected promises
  through revoke, settlement callbacks, release persistence, shutdown and table removal — callers
  settle, admission stays closed, no unhandled rejection, no fabricated handoff. A release entry that
  commits after its waiting caller timed out must be harmless when replayed later.
- Enablement stays gated on those results and on §10's measurements.

### 13. Rollout

harper#2498 merged without Ricart–Agrawala: the §11 substrate landed with the arbitration replaced.
harper-pro#822 kept its capability, participant-set, ownership and switch work and replaced its
transport with the delegation wire, the operator-agreed home map and `establishLockFreshness()`.
Neither is enabled by default: cluster record locks need `replication.recordLocks: true` on RocksDB,
and core still fails closed without `establishLockFreshness()` or an agreed home map, which no core
build supplies.

### 14. Decomposition and implementation status

Two things had to be settled before implementation, and one still is:

1. **The guarantee decision — settled, exclusion-only** (§7.3 (b), §10). harper#2540 added the
   admission stamp floor instead of the fenced and quorum-confirmed arms.
2. **The measurement gate of §10 comes before the protocol change, not after it.** Tracked as
   harper-pro#824.

The work is decomposed as harper-pro#825 (the operator-agreed home map, §4 — a `recordLockHomes`
generation, a peer digest check and the §4.3 change runbook; shipped in harper-pro#822), harper#2541 (home ring, delegations,
drain and caps, §§5/6/8, plus the three inherited substrate defects in §11) and harper#2542
(successor freshness, §7).

**Status.** harper#2541 and harper#2542's core halves are implemented: the Ricart–Agrawala state
machine is gone, and the home ring, the delegation table, recall with §6 steps 1, 2 and 4, ordered
fencing tokens, the caps, the §4.3 restart quarantine, the generation monotonicity floor and the
transport-swap grant fence are in place, with all three inherited defects fixed. **§6 step 3 —
settlement — is bounded by the commit-conflict budget (`retainForCommit(holdDeadlineMono)` /
`releaseCommitHold()`, harper#3236)**: a submitted native `RocksTransaction` retains a commit hold
on each write's `KeyLockHandle` until local commit landing (or `commitOutcome` rejection), so
`revokeLease()` defers `store.unlock(key)` and `onRelease` (`LOCK_RELEASE` emission) while the
commit is within `commitConflictBudget()`. Past `commitConflictBudget()`, `KeyLockHandle`'s
`#holdTimer` (as well as `noteOverdueLoggedCommit` between retry attempts) releases the hold so a
wedged conflict cannot pin the key forever, and a peer's own monotonic delegation lease (§5.2) can
still expire first — which is limitation (2)'s third route in §10. harper-pro#822 supplies
the operator-agreed home map and `establishLockFreshness()`; the feature is opt-in
(`replication.recordLocks: true`). A `lockRelease` that reaches a non-coordinating thread is handed
to the transport's `relayControlEntry` (harper-pro#977). Without the hook, a thread that has a
coordinator counts and warns (`droppedOffOwner`); a thread with none only warns once — it holds no
grant and no counter. **The measurement gate
(harper-pro#824) has loopback results only** (`replication/RECORD_LOCK_COST_DELEGATIONS.md`) and
remains open, and the decision to implement ahead of it was the human's, recorded here so the
sequence is not mistaken for the one this note recommends.

One behavior surfaced by implementing §6 is still an open decision, tracked as harper#2580: a
`{hold: true}` write that was staged and then unlocked is **revoked** rather than waited for when a
successor takes the key, so the request fails at commit. That is safe and it is what §6 specifies,
but it is surprising, and the alternative — draining on the transaction rather than the handle —
costs bounded-time handoff. If revoke stands, harper#2547 must say so.

**The documentation obligation is harper#2547, and it is not optional.** §10's rule that the two
limitations may not be softened is the condition on which exclusion-only was chosen over the fenced arm;
if Phase 1 ships behind its gate and the public `lock()` page still describes exclusion without them,
the tradeoff that justified the decision was never paid. It lands with or before enablement.

## Successor freshness implementation

Implementation note for harper#2542. The protocol and public guarantee are specified in §§7–8 and
§10 of the Phase 1 design above; this note records the implementation boundary and alternatives.

The stale-read hazard appears when a successor receives a clean grant while one or more predecessor
writes are still queued in its inbound replication streams. The home coordinator owns the
delegation lineage, so it owns this invariant:

> Before a successor delegation can admit, its node has applied and made visible every origin-log
> position inherited from all prior clean holders of the key; when that lineage is unavailable, it
> must complete the explicitly weaker recovery barrier or fail closed.

### Chosen implementation

Core carries a bounded `origin node name -> transaction-log position` dependency set on each held
delegation. Clean release serializes the inherited set; when the home applies that release, it merges
the release author's own audit-entry position into the set. That position is ordered after every
write the holder completed before releasing and, unlike a holder-write timestamp, is necessarily at
the head of the author's stream when committed. The home retains the merged set after clearing the
grant and returns it with the next grant. Before installing that grant, the requester asks the
transport to make every named position applied and visible. Rejection, malformed or unsatisfiable
dependencies, and timeout all hand the unclaimed grant back without discarding known lineage and
fail the lock with 503.

The home retains dependency sets independently of live grants, with a larger bounded LRU. A fixed
add-only Bloom filter records every key delegated in the current generation. Absence means virgin
only when the coordinator has observed the entire generation continuously; cold construction,
coordination loss, and generation change saturate that assumption so every unremembered key takes
recovery. A continuously observed key absent from the filter needs no barrier; a key present with no
retained set (expiry or LRU eviction) receives the recovery marker. This design asks the transport to
resolve that marker by preferring a retained durable release when available, otherwise draining every
reachable member to captured positions, and to coalesce concurrent recovery snapshots across keys.
harper-pro's transport (`replication/recordLockFreshness.ts`) does neither yet: it drains every other
home-map member to a `lockBarrier`, one barrier per wait, and a member that cannot produce one fails the
lock closed with 503. So while any home-map member is down, every recovery-path `lock()` in that
database returns 503 (the first access after a home restart or a generation change, or a key whose
lineage the LRU evicted) — stricter than the reachable-member barrier §10 limitation (2) describes.
Either way it returns the established positions so the delegation can carry them onward. Bloom false positives
only select the slower safe path; there are no false negatives while absence is trusted.

The recovery drain's fence is the `lockBarrier` control entry (harper#2625). Each reachable member
commits one on request — `writeLockBarrier(database, table, nonce)` resolves to the entry's own
transaction-log position, and the requester matches the entry on its origin, position and the nonce
it supplied — and the requester drains that member's stream until it has applied that entry. The entry is appended after every transaction the member had committed when it was asked,
which is the property no highest-key head, received tail, or sender-emitted marker has (§7.2 of the
ownership note lists the disqualifier for each). It carries only a version and a nonce, replicates
like the release, and the coordinator ignores it. `establishLockFreshness` also receives the wait
remaining on the lock deadline so the transport can bound the drain to it. A member or transport
that cannot produce a barrier leaves the recovery marker with no fence, and the lock fails closed
with the same 503 — the transport's rejection is what fails it: core does not second-guess a
positioned recovery reply beyond normalizing it: `#establishFreshness` refuses a set it cannot use,
keeps only origins in the current home map, and installs the grant on the rest, empty included.

The release wire format becomes a versioned tuple with a leading version and trailing dependency
set. The decoder still accepts the exact historical five-tuple as a release with unknown lineage;
an old or malformed entry can clear only the exact live fencing token and forces recovery on the
next grant. Unknown future versions are ignored.

No ordinary or locked-write commit path changes. A cached delegation already passed its barrier and
continues to admit locally without a transport call or dependency allocation. Puts, patches, and
tombstone deletes are all covered because the release position follows the entire critical section,
not because each mutation shape needs its own hook.

### Approaches considered

| Axis                | Candidate                                                                                                                                                 | Ruling                                                                                                                                                                                                                                                                                                                                                   |
| ------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Different layer** | Put all lineage and freshness state in harper-pro's replication transport.                                                                                | Rejected: core alone owns delegation grant/release lineage and the exact-token rule. Moving the per-key state outward would duplicate that state and permit coordinator and transport to disagree about which release advanced a key. The transport does own the stream-specific apply-visible wait, so the chosen boundary exposes only that operation. |
| **Deeper cause**    | Use only the immediate predecessor's replicated release entry as the freshness fence.                                                                     | Rejected: release ordering covers only the releasing node's own stream. In `A writes -> B inherits but does not write -> C`, observing B's release says nothing about whether C has applied A's write; the release position must be merged into an inherited transitive set.                                                                             |
| **Do less**         | Carry one scalar record version or wait only for the immediate predecessor.                                                                               | Rejected: record resolution versions are not origin-log positions, equal timestamps from different origins do not identify stream progress, and a dependent patch can require more than the winning record version. Immediate-predecessor waiting also fails the no-write B handoff above.                                                               |
| **Chosen**          | Core-owned inherited dependency sets, advanced by the trusted release-entry position, plus transport-owned apply-visible and coalesced recovery barriers. | This keeps delegation lineage in its owner, expresses progress in coordinates replication can actually wait on, preserves transitivity, leaves cached acquisitions and all commit paths unchanged, and avoids holder timestamps that may sort behind an already-advanced replication cursor.                                                             |

The release-entry position replaces an earlier per-write commit-hook design. It removes a hot-path
callback, covers every write that remains authorized when the release is committed, and cannot sort
behind a replication cursor that has already advanced. Cold-state trust is discarded whenever
history may have been missed, and a pending grant is given back on recall only after serving its waiter or overrunning `RECALLED_BARRIER_GRACE_MS` (§6).

### Applied-prefix holes

An origin's committed `lockBarrier` proves its preceding prefix only up to holes reported to the
transport. A later barrier cannot turn a terminally failed and skipped replicated transaction
into an applied write. Core's `registerReplicatedApplyFailureListener(database, listener)` reports
the failed audit-header origin `nodeId` and origin transaction-log `position`, and awaits every
registered listener before pulling another event (or staging the new `beginTxn` that closed the
failed transaction). The transport must durably record that discontinuity before its listener
resolves and reject freshness proofs crossing it until its own recovery rule clears the hole.
Registration is per apply worker; listener failures remain log-and-continue, so the transport
also owns failing closed when it cannot persist hole state. Core supplies the observation and
ordering hook; durable poison records and their clearing policy belong to the transport.
