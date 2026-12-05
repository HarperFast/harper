# resources/ — design notes

Invariants the code cannot state, why, and what enforces them; [MAP.md](MAP.md) navigates. Tests: `unitTests/resources/` unless pathed; `#N` refs are harper's.

## Full-text declarations and reader snapshots

Declarations compile to `fullTextIndexes`, never `attributes` (no stored value). One reader lease per search; only an idle reader reloads (`fullTextQueryIndex.test.js`). A native snapshot is not a record snapshot: hydration re-checks versions. Native budgets fix before `startHTTPThreads()`.

## A bare nullish id is never a collection target for `get` or `delete`

`transactional()` 400s a bare `null`/`undefined` id (a bare-null delete once emptied a table). Gaps: `{ id: undefined }`, function-form `defineResource` (`deleteNullResourceApi.test.js`).

`Table.delete(x)` stays overloaded for JS callers: an object is a query (`{}` and a `Date` match the whole table), a typed array is a composite key of its bytes. The `delete` operation promises delete-by-key behind table-level delete only, so `ResourceBridge.deleteRecords` admits a caller-supplied id only through `isRecordId`, before its first delete (Joi misses the SQL and internal callers). **A key read back from storage is dispatched as `{ id }`** (`records`, `deleteRecordsBefore`, the SQL engine's `runDelete`): the bare-array form is split at its first object part, so it cannot name a key with a binary or nested part. A one-part array unwraps to its part only for a string (`['a']` and `'a'` are one stored key, `[5]` and `5` are two) (`deleteNullPrimaryKey.test.js`).

## A primitive-id static get skips instance dispatch only behind its gate

`registerPrimitiveIdGet`'s gate checks every hook instance dispatch calls is the original (exact class only). **Add every new instance-get hook to that gate.** Async loads fall back to general dispatch (authorization runs) (`tableGetPrimitiveId.test.js`).

## An audit record carries two clocks; identity is (nodeId, log key), never a version

`AuditRecord.version` drives last-writer-wins and ETags, `txnLogKey` identity and resume cursors; `additionalAuditRefs` finds the head when they diverge.

- `isAuditEntryWrite` is the only identity test; `removeAuditEntry` keeps unknown-identity tombstones.
- `receivedIdentityRefs` holds received identities, never log keys: unaudited, the only re-delivery proof ([receipt rules](receipt-rules.md)). **Never "fix" a log key to the version** (`auditRefKinds.test.js`).
- LMDB merges keep the older version (`noAuditOutOfOrderPatch.test.js`). Duplicates use committed identity; only minted keys mark a retry's own staging (`readsOwnStaging`, `replicatedRetryDuplicate.test.js`).
- RocksDB's watermark stalls at uncommitted entries, so ref walks pass `followingCommittedRef`. Gap: history walks follow one chain, plus late messages (#3977).
- A lower key appended after an exact seek can sort ahead of another origin's matching frame. For merged keyed reads, `onlyStartKey` ends each source at its first different key (`historyReader.test.js`, `outOfOrderFullPut.test.js`).
- A replicated publish is skipped only on its logged entry (`isMessageLogged`), at or below the record's version, with abort markers on; in history older than the process only a record vouches for it (`replicatedPublishRedelivery.test.js`).
- **A record's version never moves back**: a message older than it keeps the version and refs its entry, which history walks reach by `isLateEntry` (`latePublishVersionRegression.test.js`).
- `FULL_WRITE_HEAD`: the head replaced the record and is unchanged since; any other write clears it (`fullWriteHead.test.js`).
- `NULL_RECORD`: the stored record is null, in the metadata word for fixed-offset readers (a compaction filter). Only the encode hook sets or clears it and decode hides it; it does not mean removable, and older rows lack it (`nullRecordFlag.test.js`).
- Named-log misses never fall back to `local`; `local` reads filter by `nodeId` (`auditLog.test.js`).
- Equal versions tie only within an origin, else node name orders (`precedesAudited`, `equalVersionOriginOrder.test.js`).
- Replay transactions end at `endTxn` or a log/key change, never key alone (`replayCommitBoundaries.test.js`).

## Request admission authorizes exactly what the dispatch runs

`transactional()` drops client `checkPermission` and gives a QUERY `select` to `allowRead`; only that projection is searched (`permissions.test.js`). In false mode `search`/`query`/`get` await `Table.search`'s `SEARCH_AUTHORIZATION` verdict, so a denial is never a truncated success (`asyncAllowReadSearchResults.test.js`); array PUT, query DELETE and publish take one each (`staticResourceDispatch.ts`). `rowFilter` is rechecked on the materialized record, before `limit`. A sort's `text` reaches the model only after admission (`embedSortTexts`), so a denied read never calls a paid backend. A streaming `Table.search` result stays synchronous (`dataLayer/search.ts` `for await`s it), so `#searchAfterEmbedding` returns a deferred iterable and runs `#searchSorted` in its own `transaction()`: a model call has no deadline, and the monitor tears down a snapshot reserved across one (`sortTextEmbedding.test.js`). Its read starts only when read or when its opening is awaited, and a `concat`'s opening awaits every joined model call before starting any (`startJoinedOpening`). REST reads and `search_by_conditions` await its `SEARCH_OPENING` (`searchOpening`), which a settled `SEARCH_AUTHORIZATION` does not imply, before choosing a status, since a failure after the first byte can only cut the response off; a write keeps its status, which must not deny what it committed. Awaiting it starts every search a `concat` joined, and a cursor closes only the one it reads, so REST releases the opening (`releaseSearchOpening`, once) when its body closes or is complete, and on a discard or failure (`releaseWithBody`). A non-stream async-iterable body it serialized is adapted with `Readable.from`, as every transport adapts one; a Web stream, a synchronous iterable, or a body a resource supplies that is neither a stream nor complete is released only on a discard or failure. A result that can not take the symbol, such as a frozen transform, keeps its opening in `sealedOpenings`. Refusals that need no plan come before the call; which sort leads is the plan's choice, so a leading index's checks (`searchDistance`) run first only when no condition can lead.

## Array PUT is a collection dispatch that settles every element before it fails

Each element gets its own target (`elementTargetFactory`) without `checkPermission` (it would stage as data). `settleElements`, never `Promise.all`, so a slow element cannot leave a partial PUT; the earliest-index error wins. Gap: static-mode classes get the array unguarded (`arrayPutCallerImpact.test.js`).

## Sharding resolves fixed slots through an authoritative database map

- `@sharded` hashes primary keys; `by`/`slotFrom` are test-only (harper-pro#1178). Needs RocksDB, auditing, replication.
- The slot map is never rebuilt from config; map writes serialize on `acquireResidencyMapFence`. `installResidencyMap` imports lazily: an eager import reorders boot.
- `captureResidencyOwners` pins owners for a commit and its retries; replicas never own.
- Quarantines clear only on restart; live holds are retryable (`DatabaseShardingHeldError`) and replay bypasses them.
- `blobReferenceGeneration` fences replica blob reclaim and is never cleared; unverifiable files go to orphan cleanup (`declarativeResidency.test.js`).

## Full PUT resequencing

`_writeUpdate` replays every retained newer patch onto an out-of-order PUT, or skips it. A newer `invalidate` entry is a boundary: test the entry, not the `INVALIDATED` flag. An incomplete walk converges only by full copy (#1148); one with no patches still skips on an `INVALIDATED` head (#3469; `outOfOrderInvalidatedHead.test.js`).

## Database generation and resumable positions

**No readable copy keeps its source's generation; a collection position resumes only in the current generation, with a finite cursor >= the resume floor** (`isResumablePosition`, RocksDB); below the floor a single-record resume needs a complete history walk. Rechecked at each replay yield (pruning raises the floor before deleting); checkpoint only after `resumeVerified`. Gaps: filesystem copies, base-copy back-fill before `reload`, commits below a recorded position (#2928; `databaseGeneration.test.js`).

## Origin-closed timestamp floor

**Nothing appends to `local` below the certified floor `F`** (`originClosedFloor.ts`, harper-pro#922).

- A key is reserved before the first staged write (`reserveLocalKey`), else `RocksTransactionLogStore.put` throws (a logged violation is unrepairable). **Every `local` key is minted**; a caller's value is only the record version (`uniqueLocalLogKeys.test.js`).
- A thread marks its bound pending before minting; samplers raise `proposed` before reading bounds. `localStartBound` never reads a clock (#3599).
- The floor syncs before publication where `syncWal` exists (`originFloorsDurable`). Gaps: power loss without `syncWal`, version-only re-delivery past the walk cap (#1148), older binaries, LMDB.
- Worker bounds retire only on main's `worker.on('exit')`, after its commits drain; notify passes capture `localStartBound` before draining (`subscribeProgress.test.js`).

## Historical record reconstruction (`getRecordAtTime`)

`getRecordAtTime` undoes only patches; past a newer put, delete or invalidate it rebuilds forward (`reconstructForward`): carrying an image back yields a future state (`crdt.test.js`).

## Path routing & parameterised routes

`paramRoutes` sit outside the base map so static routes win. `openApi.ts` and `components/mcp/resources.ts` each convert templates: change both (`paramRoutes.test.js`).

## Persisted relationship catalog

The operations thread loads no schema; `table()` stores `@relationship` targets on the primary descriptor. Only GraphQL replaces them, never over a drop tombstone (`schemaMigrationFragility.test.js`). A relationship has no attribute row: one under its name, as a peer's definition writes, shadows it on every load, so a declaration removes it (`declareTable`; `declaredSchemaCatalog.test.js`).

## A relationship read is authorized against the related table

`_readDenial` gates relationship steps; search has no general read gate, so REST `allowRead`, `verifyPerms` and `ResourceBridge.getSelect` admit, and nested rechecks need `checkPermission`. Uncovered: subscription delivery, root predicates (#3903) (`permissions.test.js`, `relationshipSelectionReadPermissions.test.js`).

## Typed, discoverable resources

`attributeToSchema` is the one JSON Schema source for MCP and OpenAPI; only `compileVerb` sets `bodyRequired` (`defineResource.test.js`); projections refresh per read (`schemaProjectionInvariants.test.js`).

## Conventions

- **Never remove `transactional()` from a static `Resource` method**: it owns the context's lifetime. It resolves the body before `allow*` (`requestBody.test.js`).
- **A static override owns the whole contract**: it resolves `data` and decides access; no `allow*` runs (`login.ts`).
- Predicates never mutate projection maps (`nestedRelationshipConstraints.test.js`); plain JSON skips resolvers (`searchSelectProjection.test.js`).
- **`relationship.from` accessors are synchronous** (v4 parity: `getSync`, never `get()`; `query.test.js`) and mark the request uncacheable, else a stale ETag 304s (gap: unselected `@enumerable` links).
- **Async query iteration reads related records via `loadEntries`**, checking `getReadTransactionGuard` after each await (`relationshipAsyncReads.test.js`; gaps: `.to` `asArray` on a caching table, #3588; the index switch uses `getSync`).
- **Each AND condition on a to-many relationship is existential**; a `rel[...]` group (`isRelationshipGroup`) binds to one related record. `select()` keeps what an AND matched, never an OR (`relationshipSameRecordGroup.test.js`; gap: #3762).
- **`@relationship(from, to)` joins `related[to] == local[from]`** on every path.
- New `_writeUpdate` early returns follow the blob protocol; new public members go in `TableResourceClass`/`TableResourceInstance` (`_TableResourceMatchesItsDeclaredTypes`).

## RecordObject prototype and entryMap

Each encoder has its own `StoreRecordObject` prototype, so getters stay per table; LMDB promotes before lmdb-js caches (`lmdbPrefetchComputed.test.js`). Test `instanceof RecordObject`, never `entryMap.has`; never copy a record others mutate.

## Struct mode is gated to primary DBIs (downgrade compatibility)

v4 reads struct headers `0x20-0x3f` as integers, so structs in `__dbis__` break a v5→v4 downgrade; `OpenDBIObject` allows them only on primary stores. `RecordEncoder` bails the write hook, **never clears it**: that moves the fixint boundary and the read hook misreads (`recordEncoder.test.js`).

## Non-`initStore` structure saves read inside their own transaction

`saveStructures` on `__dbis__` reads inside its compare-and-put and writes `asBinary`, so `encode` is never re-entered. **Never set `encoder.isRocksDB` on `__dbis__`**: it moves the key and strips byte `0x42` (`recordEncoder.test.js`).

## A patch that creates a record derives its primary key and created time at commit

RocksDB logs only the first attempt, so the commit fills both on every path (`completeCreatedRecord`, `createdTimeBase.test.js`).

## getFromSource() timing: promise resolves before commit runs

The commit encodes the shared record after the fill resolves, so **copy a resolved record before mutating it** (`sourceFillIndexes.test.js`).

## getFromSource() waiters share a fill that stored nothing

Same-thread waiters reuse only a committed, kept, plain-data fill (`isSharableRecord`); a source's `noCacheStore` never shares, a request's only with `noCacheStore` waiters. A thrown native Error is shared as the one error, each waiter choosing a stale record over it by its own context (`staleOnError`); a source's or a preset `noCacheStore` (read-only, dropping, issuance failure) shares no failure, since a preset hides the source's own, and neither does a fill running when such a fill rejected with that same error, so a nested private error stays private when rethrown (`unsharedFailures`); other threads never share (`sourceFillCoalescing.test.js`). `cleanup` installs terminal `unavailableResource` on drop or unload: waking waiters use that 404 and failed-fill warnings stop, even across a later close. Only an unretired class gets `closedResource` from `cleanup({ closing: true })`.

## getFromSource() keeps source versions separate from fill ordering

A source's `lastModified` caps at local time: the version is the last-writer-wins token. A first fill replaces a raced record only with a strictly greater version; executing-node tie-breaks let replicas diverge at one version. A non-advancing version carries `VERSION_REUSED` on either engine; renumbering needs a migration (`caching-rocks-database.test.js`). On LMDB an older write stores its own version, so the version can step back, and the next advancing write clears the flag even when it steps forward onto a version an earlier state held: a reader stamped with that version then misses the change. That needs a step back and a later write at exactly the earlier version, and is left open rather than spending a record flag on it (harper#4483). On LMDB one `ifVersion` guards all fill puts (`sourceFillConditionalWrite.test.js`). A RocksDB transaction's version is its clock, set at its first read and pinned by its first write, so a fill it reads must order below that clock or its later write loses. Decided when the fill resolves, as a write during the source call can pin the clock: an unpinned clock moves past the fill (`advanceClockPast`), the read taking the native clock and the write's reservation issuing the key, while the fill keeps its fetch-time version so successive fills stay in fetch order; a pinned clock caps a fill the transaction started just below it (`pinnedClock`), unless the caller set `context.timestamp` or the cap would not advance past the record's version (`writeAfterEnsureLoaded.test.js`). Left open for a pinned transaction (#4546): waiting on another request's fill, refreshing a record already within one step of its clock, and an overlapping fetch that started earlier can each leave the fill above its write.

## getFromSource() record locks outlive neither their handle nor a close

Closing the owning handle releases the fill's lock (`releaseRecordLock` ignores closed stores); otherwise `releaseFill` frees it once, at commit or when its hold ends: the source `timeout`, or `LOCK_TIMEOUT` without one. A deadline that finds nothing published publishes a 504 before that release, even after the leader answered, since its waiters would otherwise refetch; the fill then publishes nothing more, and its throttle-queued call is dropped (`expireFill`, `sourceFillTimeout.test.js`). Time decides expiry, not callback order. A waiter that another thread's fill leaves with nothing waits at most one timeout across retries (`waitingSince`), since threads share no fill; a same-thread fill it then leads or joins keeps the full timeout, because all its waiters share that deadline (`parkedAt`). Waiters never unlock; they recheck on timeout, as a close notifies no other thread (`cacheFillClose.test.js`, `sourceFillLockTenure.test.js`).

## Blob orphan cleanup: pre-saved files outlive cancelled commits

- `write.skipped` is set only when a round staged neither record nor audit entry (#3182).
- Skips clean up after commit, never inline: a retry can make the skipped write win. Abort spares files a durable log or audit entry owns (`blobsAuditReferenced`).
- A deleted file tombstones its `Blob`, so `saveBlob` throws (#2062). `cleanupOrphans` scans every retained audit value: history owns its files.
- `evict()` unlinks only from its own commit (`evictionBlobs.test.js`); an unavailable source blob never aborts a replicated apply (`blob.test.js`).

## Blob compression: policy at `saveBlob`, completeness from the writer lock

**Completeness comes from the writer lock, never the length**, and the header byte is per-file truth. Inflate verifiers settle on `error`/`close` (a `Z_DATA_ERROR` skips the `write` callback); repair never inflates on the event loop (`blobCompression.test.js`).

## Over-time transactions are aborted, not force-committed

`startMonitoringTxns` enforces the open-time limit; code committing a native handle itself opens it raw, never via `getReadTxn`.

- **A write-bearing transaction is aborted and poisoned** (422): a partial force-commit breaks atomicity. Read-only, `sourceApply` and `isReplay` ones force-commit: they cannot resume (harper-pro#348).
- The pre-commit phase gets `COMMIT_PHASE_GRACE` (its writes are sealed). **The monitor never aborts a submitted native commit.**
- **Abort markers let a retry abort a logged handle and dedup trust its log** (#3236; `mustRetryLoggedCommit`); until old logs purge a twin may double-count.
- rocksdb-js's registry is process-global, so only main reports long-lived handles (`longLivedTransactions.test.js`).

## A client disconnect cancels the request's writes

After `context.signal` aborts, `transaction.ts` stages no more of its writes: orphan intents wedge other commits (#2001). Background work uses `contextStorage.exit()` (`contextStorageExit.test.js`). **The point of no return is native submission**: a poison mid-submission aborts nothing (#1407). MQTT carries no signal (`transactionCommitBoundary.test.js`).

## Replication directives are super-user only, gated where they enter

Consumers trust `context.replicateTo`/`replicatedConfirmation`, so only super-user input sets them, checked at entry: `server/REST.ts` (header, 403) and `verifyPerms` (body). **`Table.allow*` cannot enforce this**: false-mode resources skip it (#2898; `replicationDirectiveAuthorization.test.js`). `X-Replicate-From: none` is open by design.

## A read-only server refuses writes at admission

Every write producer passes `DatabaseTransaction.admitRequestWrite()` (405); producers before `addWrite` (`lock()`, `getNewId()`, `addAttributes`, TTL eviction) refuse themselves (`readOnlyModeWrites.test.js`).

## A past-expiry record stays queryable until eviction

Eviction trails expiry (`ttlCleanupInterval.test.js`): search returns expired rows (caching tables' loaded selects refresh); with no source get, get, only-if-cached (504) and subscribe hide them (`isHiddenExpiry`, `onlyIfCachedExpiry.test.js`).

## RocksDB range activity and snapshot expiration

A scan never renews a write holder. The read owner is a symbol (`READ_OWNER`), **not a `WeakMap`**: an ephemeron per transaction costs every scavenge. A released snapshot throws 503 `ReadSnapshotExpiredError`; retry only the read (`rangeReadActivity.test.js`).

## Per-row read work on RocksDB index scans

Cached `getEntry` copies only the options rocksdb-js reads: add new ones there. `coverIndexEntries` answers covered selects without the record, overflow and `-0` keys aside (`indexRangeSelect.test.js`).

An async read loop calls `EventLoopBudget.pause()` (`utility/eventLoopBudget.ts`) once per row and awaits the promise it returns only when one is returned: after `EVENT_LOOP_BUDGET_MS` of continuous work. Neither a turn per row (harper#3241: a `setImmediate` per row cost more than the row) nor none (operations-API reads hold the main thread, which also runs analytics and answers the metrics scrape). Synchronous iteration never pauses.

- **One reader per check phase.** Paused readers queue, and each `drain` resumes one and stamps `drainedAt`. A drain that resumed every waiter at once would either chain one budget per reader into one turn or, sharing one budget, hand it to the first waiter every turn.
- **The clock starts at a tracker's first check**, so a query that finishes within budget never pauses. A tracker first checked within budget of a drain inherits the drain's start; one first checked later gets its own budget, so a stage that starts after a drained run has spent its budget can extend that run by one budget. A loop that does heavy work before its first row (`PhysicalSort`, `PhysicalHashAggregate`) checks once before it and reads the clock after it (`pauseNow`), so its first emitted row sees that time. A tracker suspended on I/O or backpressure may pause once on resume. Readers that start in the same I/O phase each take a fresh budget before the first of them queues, so ten concurrent starters can hold that phase for ten budgets: the queue bounds only readers that have paused.
- **One check per row, at every stage, on every thread.** An iterable whose own iteration checks carries `CHECKS_BUDGET`, and the transforms, the count drain and the serializer skip their check on it; a wrapper that keeps every row on the checked path (`slice`, `mapError`, `distinctRecords`, `coverIndexEntries`) copies the mark. Off the main thread a tracker reads the clock on every 32nd check (`CHECKS_PER_CLOCK_READ`), so a worker's run can overrun the budget by 31 rows: one clock read per row cost about 4% of an indexed 100-row REST query in a worker, where the main thread's bound is the budget plus one row.
- **A pause defers the same row's work**, as the old per-row turn did, so results and order do not change. A site that reads through a range after a pause rechecks `getReadTransactionGuard` (the range's own guard runs only on `next()`) and a closed latch, its own and the search's (`closeScans`), since another iterator can keep the snapshot alive. `getRecords` reads each id through its transaction, which opens a new snapshot if the monitor released the old one, as between any two of its caller's reads (harper#4643). JSONStream stops when a flush finds the readable full, at its own pause or a producer's. Node issues `_read` once per demand, so one that arrives mid-read is replayed when that read ends (`readRequested`), and a rejected step (`STEP_FAILED`) skips the stop so its failure is thrown at once.
- **Not bounded**: single synchronous calls over every row — an in-memory sort, an AlaSQL pass, `Object.values` of the legacy merge map (`_simpleSQLQuery` uses `Object.keys` instead), MessagePack's or CBOR's encoding of a materialized array — GC, and loops that drain inside one `next()`: `scanRelated`'s relationship join and the hash join's build side (bounded only by the scan feeding it). Legacy SQL's concurrent `Promise.all` merge (`IN` lists) does not pause: interleaving it would reorder string-keyed rows.

Tests: `unitTests/utility/eventLoopBudget.test.js`, `unitTests/resources/searchEventLoopBudget.test.js` (Immediates attributed to the scan through an AsyncLocalStorage marker), the budget cases in `unitTests/server/serverHelpers/JSONStream.test.js`. Main-thread measurements: `benchmarks/ops-event-loop/`.

## A read reference belongs to the handle acquisition it was taken on

lmdb-js reuses `Txn` objects, so `doneReadTxn(generation)` ignores earlier acquisitions. Gap: `disregardReadTxn()` is unstamped (#3308; `detachedReadRefs.test.js`).

## `getRecordCount`'s estimate is a heuristic, not a bound

The native estimator can undercount (`getRecordCountCallerImpact.test.js`); only `exactCount: true` is exact.

## Auto-increment id ranges are claimed by compare-and-replace

`replaceIdAllocation` writes only if the stored range is unchanged. **Compare the value, never `entry.version`**: a range stored before #1762 has none, so a version check always passes. On RocksDB the range is written with the record header, since a header-less value starting with structure id `0x42` reads as one (#1762), and `LOCAL_ONLY`, since it is this node's alone. `readIdAllocation` reads such a legacy value with `noMetadata`, decodes below record promotion (where a resolver named `start` or `end` would answer for a bound), and reads through the compare's transaction, never the record cache. **`maxSafeId` never passes a stored end, and an extension proposes from the live counter, not the id that queued it**: a bound or proposal past what is stored lets a restart reissue ids (#3420; an LMDB synchronous extension still sets it inside the outer transaction). An extension takes another writer's end only from a range starting at or below the counter it read, capped below the first key its scan found, or from a range the counter has since moved into (a sibling's relocation); a compare loser takes the winner's end unchecked (#3022). A missing range (after `clear()`, or undecodable bytes) is stored again from the live counter, so its end passes every bound proposed from a lower counter (the counter moves down only at a relocation, #3022); and a thread whose first id finds the process's counter already live takes a stored end only if it covers that counter (`idAllocation.test.js`). **The synchronous extension checks the id it issues, and issues another while that one is stored**: its scan starts at the live counter, past that id, and a hard kill can lose the newest range end while the transaction log replays the rows under it (#4606), so a restart's first id can be a stored row that `create()`'s no-id branch would replace (#4609; an existence check at commit is #1745).

## Replicated apply failure listeners

**After a terminal apply failure nothing is pulled until every listener is awaited**, keyed by log key, not version. Transports register on every applying worker before delivering. A listener persists outside the source transaction, resolves once durable, is idempotent for `(nodeId, position)` and never awaits the source commit; a failing one never stops the others, a hung one backpressures the source (`replicatedApplyFailure.test.js`).

## Source transactions are delimited per connection, and a transaction log holds one origin

`Table.sourcedFrom` keeps one transaction per `txnStream` token (#1162). Each origin has its own log, keeping keys unique for exact resume. `onFailure` returning true holds the stream; `originFloors` merge only from streams passing it (`sourceTxnStreams.test.js`).

## Repeat writes to the same key in one transaction carry their state forward

No engine refreshes a staged base from a read, so `addWrite` chains same-key writes (`linkWrite`), each taking the prior `stagedEntry`, or indexes keep intermediate values (#1968). The chain key is the store encoding (`writeKeyId`). **Staging order must equal execution order** (#2211); gap: `_writeRelocate` saves eagerly. Publish leaves the record unchanged but still dedups (`publishRecordState.test.js`).

## A tracked instance commits only what it changed, as plain data

`validate` substitutes `collapseChanges(...)`. **A read never becomes a write**: it would beat an older out-of-order patch and, on retry, restore stale state. CRDT operations stay operations (`trackedUpdateCommit.test.js`).

## A delete re-delivered onto its own removal is a no-op

If the same write (origin, log key) emptied the key, `_writeDelete` writes nothing; else each re-delivery appends an entry peers re-forward (harper-pro#826; `replicatedDeleteRedelivery.test.js`).

## `ImmediateTransaction` saves chain on `operation.innerCommit` and forward retries

`ImmediateTransaction.save()` awaits `operation.innerCommit`, else a second write returns early (`recordLock.test.js`). During a retry it forwards to the retried handle, else it recurses (#2825; `immediateTransactionConflictRetry.test.js`).

## A transaction is joinable as a scope only if it stages its writes

A self-committing `ImmediateTransaction` reports `OPEN` with no commit owner. **Join sites ask `isJoinableScope()`, never `OPEN`**: joining one made `transaction()` self-commit each write and skip its abort (#2292; `contextTransactionCallerShapes.test.js`). A spent self-committing link is rebuilt, never reused (#2323); `scopeOwned` is not the test (`releasedSlotScope.test.js`).

## The RocksDB codec is a deployment setting, resolved once per process

`DB::Open` opens column families together, so `getRocksCompression()` freezes one codec; native WAL stays on for root and `__dbis__` (`rocksCompressionOpen.test.js`).

## Schema migration and `runIndexing` internals

`runIndexing` checkpoints only after the writes it covers settle; a failure sets `indexingFailed` (503, never partial). **Set `dbi.isIndexing` on any dbi created mid-build**: `resetDatabases()` reopens tables (`indexBuildAbandonment.test.js`). A `@computed` index rebuilds on `computationChanged` (`requestComputedIndexRepair`; `computedRedeclare.test.js`). Every reload, the declaring thread's own included, replaces live attributes with catalog rows, so a declaration rewrites a row when any declared field differs (`DECLARED_METADATA_FIELDS`), and a build writes only its own fields, under the declarations' lock, over a row that still carries its id (`putIndexBuildRow`). A reload unregisters an index no row opens but never drops its store: other threads still write to it until they reload (`initStores`; `declaredSchemaCatalog.test.js`).

## Cluster-origin table definitions are additive-only

An `origin: 'cluster'` definition is a peer snapshot, so `table()` only adds from it; drops never converge via gossip. `@table` omitting a TTL clears it; `table()` omitting one keeps it (`clusterSchemaMerge.test.js`).

## `drop_attribute` never removes the primary key, and a strip keeps each row's version

`removeAttributes` refuses the primary key (400) before any change (#3574). `stripAttributeValues` keeps each row's version and metadata; a raw `put` drops the metadata prefix (#1762; `stripAttributeValues.test.js`).

## A table is invisible to catalog scans until its create is complete

`table()` writes the primary-key row last, and `initStores` skips tables without one (`createTableCatalogOrder.test.js`).

## A keyless table's bare catalog row names its primary store

A bare `<table>/` row may lack `name` and `isPrimaryKey` (#3225), so use `isPrimaryCatalogRow`; a later-declared key is cleared (`keylessTable.test.js`).

## Per-origin subscription checkpoints

`checkpoint()` encodes one boundary per origin. **If any known origin lacks a qualifying floor, there is no checkpoint.** A floor publishes only after its pass drains; a live certified subscription is `ungated`: the `startTime` gate drops late lower-key commits. Only `updateRecordedSequenceId` writes `[seq, P]` rows. A `checkpointInterval` event is queued behind what it covers, the first at `goLive` and none before it: a replay's boundaries can name origins the client's token did not. A capture of equal floors keeps its object (`sameCertifiedFloors`), so an idle tick is one identity check (`subscribeCheckpoint.test.js`). **No checkpoint starts the local log at or below a `reload` marker appended before the subscription registered**; its replay would be refused there. `writeReloadMarker` raises `WORD_UNRESUMABLE` to the marker's key before staging it, the process's first open of a log that holds entries seeds the word with a clock sample (`seedUnresumableThrough`), and a subscription samples it once on registering, since a later marker reaches its listener. `liveBoundaries` compares the sample with `resumeBoundary`: the fold can start the local log `MAX_OVERLAP_MS` below the local floor (`originFloorRestart.test.js`).

## Subscription version selection

`eventFromAudit` delivers only at the current primary version unless `includeSuperseded`; `currentEntryForAudit` relies on `readAuditEntry` decoding a fresh object per entry (`subscriptionEntryRead.test.js`, `subscriptionLatePatch.test.js`). **Timestamps are no delivery boundary**: commits finish in any order, so the snapshot never advances `startTime`, save an `includeSuperseded` one without progress (`subscriptionLateCommit.test.js`). A `reload` marker closes position-keeping subscribers (410; `reloadMarker.test.js`), **except one requested with `RESENDS_RELOAD_IN_BAND`** (a table's event stream): it is re-sent like any other subscriber, and `fenceReload` ends its positions for good. `unresumableThrough` becomes Infinity on the subscription, so no log-key id follows (a live event the re-send interleaves with is serialized ahead of rows queued after it), and on its progress, so no checkpoint follows: the copy also removed rows without a history, which the re-send cannot report, and a token after it would let the client keep them; a `{ type: 'checkpoint', reloadedAt }` event moves the consumer's log key to the marker (`subscribeCheckpoint.test.js`). Only a whole table is re-sent: a single record or a prefix that requests it ends at the reload instead (`endsAtReload`, on either engine), since the re-send cannot report a removed record and a prefix's scan range is not its scope (#3481).

## Audit-store `'committed'` notification batching (`transactionBroadcast.ts`)

**Registration is the delivery boundary**, except a backlog over one batch, a subscribe inside a dispatch, or an entry behind an uncommitted transaction (#2928; `subscriptionRegistrationBoundary.test.js`). Passes never share an iterator and skip a closing store. **The ancestor key walk must strictly shrink** (#2687; `transactionBroadcastKeyWalk.test.js`). **Ending a subscription never reshapes an array a loop walks** (`transactionBroadcastEndDuringDelivery.test.js`). **No announced commit leaves a `whenNextTransaction()` waiter asleep (one wake can cover several), and on an open store a fresh, unpinned read the waiter then begins sees it unless the reset failed, which is logged**: every rotation goes through `wakeCommitWaiters`, which first drops the thread's LMDB read snapshot unless the store is closing or closed, as every pass does before it scans (lmdb-js resets it after another thread's commit only on a timer that the next notification in the same dispatch can beat), a cross-thread pass whose last subscriber ended still wakes, and only `whenNextTransaction` creates the promise, always with the cross-thread listener (`commitWakeVisibility.test.js`).

## `createBlob(readable)` and `table.put()` don't synchronously drain the source

`put` can resolve before the commit saves the blob: finalize source-derived state after `storageInfo.saving` settles.

**On RocksDB a write is encoded before its stream ends**, record and log entry both without the size, and a staged log entry cannot be replaced. So once a commit has waited for a blob `save()` noted as unsized (`blobsAwaitingSize`), it re-stages that handle's writes on a fresh one (`stagedBeforeBlobSizes`, `openReplayTransaction`) and aborts the original unsubmitted. A copy decoded from the first staging is a separate instance: `withRestagedBlobSizes` sizes it by file id, in the re-stage and in the replacement's retry rounds (`streamedBlobDescriptorSize.test.js`). Nested blobs, which no commit waits for, stay unsized, and a `sourceApply` is never re-staged, a policy until harper#4329: most of its writes do not await their blobs.

## Table drops, the `dropping` tombstone, ghost tables, and lifecycle stamps

Nothing spans column families and catalog rows, so `dropTable()` writes a `dropping` tombstone first; boot (`completeInterruptedDrop`) or a same-name create finishes it. A dead peer generation 409s before any store opens (`isDeadGeneration`). Names with history get a generation suffix (#3102; `dropTableLifecycle.test.js`).

## The exclusive `update-attributes` lock is a bounded synchronous wait

The lock can time out, so `table()` takes it before mutating the live `Table`. **Locked sections stay synchronous**: the wait blocks the event loop (`updateAttributesLock.test.js`).

## RocksDB transaction log purges are database-wide only

Tables share logs and purges delete whole files, so a table-scoped purge is 400 (#2049; `deleteTransactionLogsBeforeRocks.test.js`).

## Boot replay reads bypass the primary-record cache, and replay limits never establish data loss

Replay reads bases with `uncachedRead`: cached WeakRefs kept the backlog alive (#2950). Its guards prove neither durability nor peer completeness: copy and verify before re-cloning (#2951).

Replay starts at the recorded flush position, which can trail the store, so it re-delivers writes rows already hold. Re-applying one at its own version sets `VERSION_REUSED` (full-text search then drops the row) and folds an `add` twice. The replayed entry is in the log either way, so a log lookup proves nothing (`isReDeliveredDuplicate`); `replayRowHolds` takes proof from the committed row only: its refs, its head's log key (a version is one only when no ref names another head), or its predecessors' keys and refs reaching the write's key from its origin. An edge recorded without an origin resolves, above the audit floor, to the one origin's entry at that key with the version the successor recorded (`originLessEntry`); two origins there decline it. A row without refs proves the replayed write at its own key and version: live apply discards a peer's update or relocate at that identity unlogged, a `local` key is never a caller's value (`reserveLocalKey`), and a delete or invalidate also needs the row to show how its transaction ended. A predecessor present only as a base copy has no entry, so a lost write at its key and version is taken as held ([harper#4658](https://github.com/HarperFast/harper/issues/4658)). The store holds a transaction whole, and its column families flush together (rocksdb-js `atomic_flush`), so a held row's index entries are held too; once a frame's write to a record re-applies, its later writes to that record do, and a full put or delete fills an owner stub its own frame did not leave. Without proof, or past the depth cap, the write applies as before (`replayHeldWrites.test.js`).

## Query-plan range estimation blends statistical estimates by confidence

- **The estimated range is the executed range**: `getRange` and `estimateCount` share `translateIndexBounds` (`searchBooleanFalseIndex.test.js`).
- An AND ignores non-finite legs (`estimateFilterOnlySibling.test.js`; gap: `intersectionEstimate` multiplies `Infinity` into the row hint).
- **Null and omitted values match alike on every path** (`nullOmittedScanFilterParity.test.js`).
- **An AND leads with its narrowest index-driving condition** (`conditionDrivesIndex`). Only a lead in sort order (`scansInAttributeOrder`) streams the sort.

## Chained query conditions scope one array element; FIQL tokens always advance

`a=ge=X&=le=Y` collapses in `prepareConditions` so both paths agree; separate legs match any element (`query-array-scoping.test.js`). Values (not `target` or pattern text) convert to the leaf type (`coerceConditionValue`; `restConditionCoercion.test.js`; #3950). **Every FIQL token must advance** in `parseBlock`, or the regexes loop (`query-parse.test.js`).

## A table declaration lands where the application's `databases` binding points

Branched applications declare via `scopedTableFactory`; branch classes keep the logical name, so schema statics stay refused (`assertSchemaMutable`) and never emit `updateTable` (`branchDatabase.test.js`).

## Ordering an in-memory result set reads each record at most twice

`transformToOrderedSelect` resolves sort keys once per row; the comparator never reads the store (#2675). A content sort reloads a stub (`prepareForSort`), so sorted and unsorted reads match.

## A related-table read uses the related table's own database link

A read transaction belongs to one database, so a related read uses the related table's (`_readTxnForContext`); abandoned post-commit leases are reaped (`crossDatabaseRelationship.test.js`).

## `enc:v1:` env values wait for a registered decryptor and never fail the boot

`loadEnv.ts` defers an encrypted value until a decryptor registers, never exposing ciphertext (`secretDeferredReplay.test.js`).

## Closing an LMDB database closes its environment, never its dbis

Closing a dbi after its environment is a use-after-free, so `closeDatabase` closes only the root, once; only `closed` counts (`lmdbCloseCompletion.test.js`). lmdb-js double-frees on a failed open: **every `.mdb` under the storage paths must be LMDB** (#2669).

Startup compaction closes and unregisters the source graph before replacing the LMDB file. `prepareLmdbCompaction` requires a single root outside `system` and checks that no other registered root opens the same inode. The catalog reload then opens new stores and table classes without disturbing other roots.

## A root whose handles are closing is never handed out

For the whole of a `closeDatabaseGraph` call its roots and names are counted in `closingDatabaseRoots` and `closingDatabaseNames`: a rescan skips them (`databaseRootUnavailable`, `openUnlessBlocked`) but keeps the database and its `definedDatabases` root mapping for the close to unregister, and `openDatabaseRoot` throws `DatabaseClosingError`, so nothing outside the captured graph attaches to it. A close that throws after its handles began closing hands its roots to `incompleteDatabaseCloses` before the counts drop, and `openDatabaseRoot` refuses that record's names too, since an alias's computed path is not its root's. An LMDB root's `close()` frees its read transaction before the environment closes, and a read in between renews the freed transaction (`closingDatabaseRoot.test.js`).

## RocksDB teardown closes every wrapper the database opened

Each reused wrapper is recorded in `ownedRocksStores` and closed before the root, or `restore_backup` finds the database open (#3120). Never close one because the graph dropped it (`closeLoadedDatabases.test.js`).

## A local-only write marks its record and audit entry, and replay keeps the mark

`LOCAL_ONLY` sits in the entry's `extendedType` and the record's flags; replay, which never re-appends, re-derives it from the entry (`localOnly.test.js`).

## Legacy residency includes the writer, and a patch over a stub stays a stub

`_writeUpdate` adds this node to a residency that excludes it. A patch over a stub stays a stub (#2257; `writerResidency.test.js`). **Residency stubs** are projections local-only collection reads skip; over one a computed index's old value is a guess (`existingIsStub`, #2370; `residencyReads.test.js`).

## A read keeps a fetched record as a local replica and never relocates it

Replicas are RocksDB-only audit-free `REPLICA` rows with the stub's identity (`_storeReplica`, harper-pro#436). **Admission keeps only the stub's own head write, and only when no later fold can change it** (`answersStub`, #3640). The header deadline slides independently of record expiry. Cleanup demotes overdue or undated replicas. Demote all replicas before downgrade (`residencyReplicas.test.js`). Pressure reclaim visits keys within the cutoff in primary-key order (formerly oldest deadline first), with a 30 s age floor (`replicaStorageReclamation.test.js`).

## `replicatedConfirmation` counts only the residents of each written record

Peers acknowledge a position even for a stub, so `confirmationTarget` counts only each write's owners (harper-pro#1031; `residencyConfirmation.test.js`).

## Replication confirmation failure means the linked writes committed locally

`replicationUnconfirmed` is `retryable: false`: the writes committed locally, so a replay could duplicate them. A nested commit's flag never vouches for an enclosing scope (`replicationConfirmationOutcome.test.js`).

## This node's short id is 0, confirmed per audit store

`getIdMappingRecord` maps this node to 0 (`thisNodeId.test.js`).

## Query primary-key identity is the stored encoding

`CandidateKeySet` compares keys by store encoding (`writeKeyId`), never joined strings: `['t', 7]` and `'t\0007'` join alike (`searchKeyIdentity.test.js`).

## Validation keeps a patch operation and coerces only its operand

`validate` keeps the `{ __op__, value }` envelope: a bare scalar turns an increment into an assignment (`validation.test.js`).
