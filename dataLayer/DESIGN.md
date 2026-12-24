# dataLayer/ — Design notes

Backup and restore, version gating, system-table bootstrap, storage migration and the legacy SQL executor.

**Read this when:** touching `rocksdbBackup.ts`, `restoreMarker.ts`, `blobBackup.ts`, `restoreArchive.ts`, `archiveStaging.ts`, `restorePull.ts`, `archiveSources/`, `hdbInfoController.ts`, `upgrade/featureActivation.ts`, `bin/copyDb.ts`, `json/systemSchema.json` or `SQLSearch.ts`.

Index of every design note: [DESIGN.md](../DESIGN.md).

---

## Version gate at startup: downgrades prompt, and only the minor direction is confirmable

`getVersionUpdateInfo()` (`dataLayer/hdbInfoController.ts`) compares the store's `data_version_num` (latest `system.hdb_info` record) with the binary's version on every start. Data newer by a **major** is refused; newer by a **minor**, `forceDowngradePrompt()` asks, and yes records the data version down and boots (upgrade directives are additive and downgrade-compatible — see [Struct mode is gated to primary DBIs](../resources/DESIGN.md#struct-mode-is-gated-to-primary-dbis-downgrade-compatibility) and `patchHdbSecretIsHashAttribute` in `upgrade/directives/5-2-0.ts`).

- `CONFIRM_DOWNGRADE` (env var or `--CONFIRM_DOWNGRADE`; argv wins, `assignCMDENVVariables`) answers non-interactively. With no override and no TTY the prompt throws rather than blocking (#2046). `upgradeCertsPrompt()` has the same guard, honoring `GENERATE_CERTS` first. Upgrades never prompt (`bin/upgrade.ts`).
- Enforced by `integrationTests/upgrade/minor-downgrade.test.ts` against each release in `HARPER_PREVIOUS_MINOR_PATH`. Known exception (#3102): a table created on 5.3.0+ reads as empty on 5.2.x, and rows 5.2.x writes to it vanish on re-upgrade. Before a downgrade from 5.5, [drain replicas](../docs/reference/database/schema.md#replicaexpiration-and-replicarefreshfraction) on each node. Older builds misread the deadline field in their row headers.
- A suite that sets the override through `process.argv` leaks it to later files in the same mocha process; save and restore it (`unitTests/dataLayer/hdbInfoController.test.js`).

### `rollbackVersion` holds one-way features off (`upgrade/featureActivation.ts`)

A feature the previous minor cannot read registers with `registerGatedFeature`: off by default while `rollbackVersion` names an earlier version, until `activate_features` (restart-bound: the next start). Symbol comments state the rules, except:

- A feature tolerates being off over its own data: the key or a `false` can arrive later.
- Per node: a replicated format must not register until senders write for the lowest peer's `rollbackVersion`.
- Each minor, re-pin `integrationTests/upgrade/previous-minor` and its `integration-tests.yml` step.

## Opening a source LMDB DBI for migration must thread through `compression`

When `migrateOnStart` opens a source LMDB primary store for the RocksDB copy, it must set `dbiInit.compression = attribute.compression` from the `__dbis__` entry before `sourceRootStore.openDB(key, dbiInit)`, as `databases.ts` does. Without it lmdb-js installs no decompression layer, msgpackr misreads compressed bytes in `0x40–0x7F` as shared-structure refs, and `loadStructures` recurses into a stack overflow.

The persisted `compression` is LMDB-shaped: falsy (`''`, `false`, `null`) when disabled, `{ startingOffset, threshold, dictionary? }` when enabled. rocksdb-js >= 2.6 rejects `''` and booleans and treats unset as "keep the family's codec, or lz4". So every RocksDB open takes the one per-process codec, `getRocksCompression()` (inside `openRocksDatabase`; see [The RocksDB codec is a deployment setting, resolved once per process](../resources/DESIGN.md#the-rocksdb-codec-is-a-deployment-setting-resolved-once-per-process)), derived by `toRocksCompression()`; never pass persisted attribute compression to a RocksDB open. `bin/copyDb.ts`'s `openRocksDb` applies the same codec, because a full migration is the one moment the whole dataset is written, and files written uncompressed stay so until rewritten.

### Migration carries every header field and catalog row

`copyDbToRocks` re-encodes every primary record through `setNextEncoding`, so each header field a decoded record can carry must be passed there, the audit refs included. `RecordEncoder.encode` refuses a payload flag (`PAYLOAD_FLAGS`, plus `HAS_REPLICA_DEADLINE`) without its payload: a flag alone makes `decode` read body bytes as header, so a field added without migration plumbing fails the migration instead of corrupting it. The copier writes with `putSync` (rocksdb-js's `put` only wraps it in a promise) and fails on any record or index entry it could not write (a record: `migrationAuditRefs.test.js`); a read error resumes at the last key read. Refs over the target header's budget are trimmed as on any RocksDB write.

Both `__dbis__` walks pass `start: null`: lmdb-js's default start skips Symbol keys. Compaction copies every Symbol-keyed row but the structures dictionary, last, so an interrupted copy claims no coverage. A migration keeps only `LOG_INDEPENDENT_CATALOG_KEYS`: `[seq, …]` and `[copyBound, …]` rows certify coverage of a transaction log the migration does not carry (`readOriginStates`). Both targets use the runtime catalog codec: a plain encoder writes 32–63 as a fixint the runtime reads as a struct (`copyDbCatalogSymbols.test.js`).

## System table bootstrap: `systemSchema.json` + upgrade directive

A new system table needs three changes:

1. **`json/systemSchema.json`** — the entry; fresh installs create it in `utility/mount_hdb.ts:createTables()`.
2. **`utility/hdbTerms.ts`** — the name in `SYSTEM_TABLE_NAMES`.
3. **`upgrade/directives/<version>.ts`** — provisions it on existing installs; registered in `directivesController.ts`, each module default-exporting `{ version, sync_functions, async_functions }` (copy `5-1-0.ts`, which uses `bridge.createTable` as `mount_hdb` does).

   **Version the directive to the first release that ships the dependent code.** Directives run only when `current_version < directive_version <= upgrade_version` (`getVersionsForUpgrade`); `hdb_deployment`'s, mis-tagged `5.2.0` for code shipped in `5.1.0`, never ran on `5.0.x -> 5.1.x`, breaking replicated `deploy_component`. `compareVersions` sorts a pre-release above its GA, so an install on `5.1.0-beta.x` never runs a `5.1.0` directive.

Set `audit = true` on the directive's `CreateTableObject`: `createTables()` audits every system table on a fresh install, so a directive without it makes upgraded nodes diverge. System tables replicate unless named in `NON_REPLICATING_SYSTEM_TABLES` (`resources/databases.ts`).

**Adding an attribute to an existing system table** needs only the schema entry, provided the shipping release's directive runs `registerSystemSchemaAttributes` (`upgrade/systemSchemaAttributes.ts`): an upgraded install keeps the catalog its table was created with (#2659). It adds what each catalog lacks, never removes or changes, so every directive can list it again. `mount_hdb` and the directives pass `table()` a copy of each attribute list, since `table()` keeps the array as the live attribute list. A system table its owner also declares at runtime (the analytics tables in `resources/analytics/write.ts`) lists the same attributes, indexed the same, in the schema: a runtime declaration replaces the list, so an attribute only the schema names is dropped there and registered again, indexed, at the next upgrade.

**A replicated system table whose owner declares more than a name list** (a table-level `expiration`, an index) needs that declaration on every node, every boot. `hdb_oidc_token_use` is the case: `security/authn/oidc/tokenUseTable.ts` holds its one definition, which `bin/run.ts initialize()` applies after the upgrade step and before workers start, as do the 5.3.0 directive and the exchange path. Rows carry their expiry as record metadata, which replication applies; the table's `expiration` arms the cleanup scan. Every other route to a copy leaves it partial:

- A node not yet upgraded gets the table from a peer's `DB_SCHEMA` handshake, which carries names, types and the primary key but never `indexed`, `expiresAt` or `expiration`, and no peer repairs it afterwards; the directive then finds the table present.
- A node that never runs the owner's code path never declares the rest, and its replicated rows are never removed.
- An install on a pre-release of the directive's version never runs it (the `compareVersions` caveat).

Repeating a local `table()` declaration repairs any of these in place, keeping every row, and is a no-op once the shape matches. Storage-layer limit: a dropped attribute's index store stays on disk, since `table()` looks it up by table name. The certificate verification tables follow the same pattern through `security/certificateVerification/verificationTables.ts`; their rows are covered in security/DESIGN.md.

## RocksDB restore: the restore lock + marker protocol (`dataLayer/restoreMarker.ts`)

`restore_backup` closes the database on every thread, purges its directory and installs the backup.
What keeps that safe:

- **Nothing is purged until the backup verifies (harper#2965).** `purgeAllFiles` deletes before it
  copies, so `backups.verify` (checksums, plus `verifyTables`) runs first, in the repository, as phase
  0 of the child's `apply-and-prove` on every route and retry. Selection and manifest checks run under
  the repository lock before the claim, so the backup checked is the one pinned. Online it runs after
  the close and `verifyDatabaseClosed`, so no acknowledged write is lost to the purge.
- **Metadata lives in the reserved `` `restore` `` directory beside the database directory**, keyed by
  `sha256(basename(dbPath)).slice(0,32)` (avoiding name clashes and `NAME_MAX`). `<key>.lock`, an OS
  flock, serializes restores; `<key>.restoring`, fsynced just before the first destructive step
  (`markRestoreDestructive`), means destruction began and has not finished, and its first line maps it
  back to the directory. The backtick is the one filesystem-legal character `schemaRegex` forbids; the
  startup scan skips the entry (harper#2033). Marker + held lock is in progress; marker + free lock is
  a crashed restore awaiting a rerun (`scanBlockedRestores`).
- **A recovery never clears a marker it found.** `claimRestore` samples `preexisting` under the lock;
  such a run failing before destruction keeps it, or a reload would publish the partial directory.
- **Closure is verified, not assumed.** The `close` phase waits for every recipient, job workers
  included, to acknowledge or exit (else a retryable 409 after 30 s); the parent then polls
  `getRegistryStatus()` until the path has no instance.
- **The close fences blob work, not just handles.** Each worker refuses saves under every name it
  holds the directory by, stops reclamation and orphan walks, awaits dispatched saves and unlinks, then
  acknowledges. The fence records its restore's token, so overlapping restores cannot lift each
  other's. Lifting it discards queued reclamations (their paths are reused) unless the restore aborted
  before destruction, and precedes the reload's rescan, whose replay saves blobs.
- **A component-held database cannot be restored online.** rocksdb-js counts handles per path with no
  owner, so `verifyDatabaseClosed` waits `DATABASE_CLOSE_WAIT_MS`, then 409s naming `on_restart=true`
  and the offline CLI; `system` is refused online up front. The CLI falls back offline only when the
  local server is stopped, and a saved loopback `last_target` does not prove this install, so
  destructive operations refuse rather than fall back (harper#2032).
- **Job workers close their handles on exit** (`closeLoadedDatabases` in `jobProcess`), or every
  restore after a `create_backup` job would fail its closure check.
- **The child stamps a new generation before proving it** (`stampDatabaseDirectory`,
  [database generation](../resources/DESIGN.md#database-generation-and-resumable-positions)). A staged
  archive is stamped while the target still serves, so `applyStagedAndProve` stamps it again after the
  swap: same id, which a retry matches against `staged.json`, and a wall-clock epoch, or a portable
  position from that window resumes (harper#5484). It fences the window only while the old writer's log
  keys stay behind that wall clock: a record-lock claim or a backward clock step can put them ahead.
- **Drop and restore share the lock.** `dropDatabase` takes the restore lock for every root and
  publishes a `.dropping` marker (blob identity and pinned blob paths under a digest) before deleting
  any, removed once every root and blob path is gone. Scans and opens reject a marked root's whole
  graph, and a retry re-enumerates the graph without the catalog. A configured `databases.<name>.path`
  is the exclusive root of one graph. Every open runs under `withRestoreExclusion`, so the marker check
  and the open are one critical section; `throwIfBlockedByRestore` is only a cheap pre-check.
- **The child probes RocksDB's `LOCK` and fails closed**, since `purgeAllFiles` takes no lock and the
  offline route rests on a PID heuristic. Only `isRocksDbLockError` (matched by message) aborts with
  409; any other open failure is what a restore recovers.

Known limitation: the flock is process-owned, so a restore job thread that dies inside a live process
keeps restores at 409 until restart; its child dies with the IPC channel, and the child's own lifetime
lock blocks a claim until it has.

## Backup repository coordination: the management lock, pins, and the restore exclusion (`dataLayer/backupRepository.ts`)

- **The management lock.** rocksdb-js's `.backup.lock` covers only engine files, so every Harper
  mutation takes `withBackupRepositoryLock`, and a create holds it across `db.backup()` and
  finalization (harper#2031). It waits 30 s, then 409s.
- **`purge_backups` names its ids first**, sorted by `backupId`, checks them against pins, then
  removes them in one call.
- **A pin lives exactly as long as its restore's lock, marker or receipt (`pinIsLive`)**, so it needs
  no owner, expiry or sweep. A marked `target_database` is proved this source's debris by the marker's
  `source` line (`assertTargetClaimable`), never by a pin, except a marker that predates the line
  (harper#3106); an in-place restore is always admitted, and any repository may claim a target whose
  whole replaced footprint (directory, plus blob roots when the backup restores blobs) is empty. The
  existence check and the pin are one step under the management lock. A rerun over an interrupted
  attempt, marked or only recorded, `immutable_source` too, carries that receipt's pins
  (`inheritedPins`) and retires them (`superseded_pin_ids`) only once its own source has proved: until
  then the earlier backup may be the blocked database's only recovery source, and a pin dropped from
  the trail would re-arm the next time the target is blocked. The exception is a claim that fails
  before it marks the target: the database is intact, so it releases its own and the inherited pins
  (`abandonOrRelease`).
- **The restoring marker is an exclusion, not a check.** `withRestoreExclusion` holds the restore lock
  shared across the marker check and the open; `checkRestoreState` probes shared. On an unwritable root
  it degrades to the marker check and warns once.
- **The marker is published temp → fsync → rename → parent fsync**, and an intact one is rewritten
  only to change its source.

## Restore publication: receipts and the publication boundary

Online and offline restores publish through one protocol, because copied files are no proof that the
restored generation is usable.

- **Process boundary.** The parent (job worker or CLI) owns the lock, marker, pins, membership lock
  and every durable decision. The child (`runRestoreChild`) runs verify → probe → purge → blobs → stamp
  → prove, so a native abort on untrusted data costs only the child. It takes the instance slot and the
  target's `<key>.child.lock`, waits for `authorize`, and exits untouched if its receipt names another
  attempt. It sends `destroying` and waits for the marker before its purge, so the marker exists
  exactly when destruction may have begun. A child whose IPC channel is open never exits on its own,
  and its exit can stall in native teardown (RocksDB retrying a close that failed), so the runner
  kills one that has not exited `EXIT_AFTER_OUTCOME_MS` after it reported; the run still settles from
  `exit`, so a retry never meets the child's locks.
- **Receipts (`<key>.intent`).** Written under the lock before anything destructive; `committed`, with
  the evidence, before the marker clears; deleted last, only by its `operation_id`. Clearing the marker
  is the publication boundary: before it a failure leaves the target blocked and rerunnable; after it
  the restore is only finished, by the next claim (`finishOutstandingRestore`) or startup, never
  re-applied. Online, the job reads `COMPLETE` only after the reload broadcast returns. A receipt not
  committed, or unreadable, reserves its database: no thread opens it. A readable one leaves a handle a
  thread already holds loaded through a rescan (`databasesBlockedByRestore`), since `on_restart`
  reserves a database every thread still serves; only a marker or the restore's own close unloads it.
- **The proof.** Required column families are checked against `requiredStoreNames`
  (`openRestoredGeneration`); replay runs with `policy: 'restore'`, failing on any skipped entry, torn
  transaction or corrupt frame; `assessBlobReferences` decodes every record strictly, and a reference
  with neither a file nor a capture marker fails unless `accept_unverified_blobs`. A managed restore's
  references resolve through the parent's `blobRoots`, where it wrote the files (`prove`), never the
  child's own configuration, which only bounds the backup's blob root count before the purge.
- **Derived indexes are rebuilt, not restored.** A backup never holds a native index file (an HNSW
  plane, a full-text directory). The proof's generation starts no derived index
  (`openRestoredGeneration`): one would write into the generation being proven and still run after its
  close. An HNSW index's node mappings and cursor live in RocksDB, so they come back without the plane
  they name; once published, the index rebuilds at its first ownership (`derivedStorageLost`).
- **Peers.** Every route refuses with replication peers (`hdb_nodes` rows other than this node, or
  `replication.routes` as this process started with them); an offline `system` restore checks routes
  only. While `system` is restore-blocked the census refuses rather than read it. Peer-adding
  operations hold `.replication-membership.lock` shared (`fenceMembershipChange`); a restore holds it
  exclusive from its peer check to the boundary. Startup finalizers publish without it (#4043). This
  relies on harper-pro's `add_node_back` also running through `chooseOperation`.
- **Startup.** `finishCommittedRestoresBeforeStartup` (`bin/run.ts`) finishes committed receipts with
  no job row before `system` loads, and drops `applying` receipts with no marker (never a restart
  receipt, which is its request). `recoverRestoresAtStartup` runs once, first on the main thread in
  `loadRootComponents` (before secret custody, application install or any component, never from a
  worker-replacing reload), settling the rest and running restart restores. Without directory fsync
  (Windows) the evidence says `durability: 'no-directory-fsync'`.

### Restart restores (`dataLayer/restoreIntent.ts`)

A database a component holds cannot be closed while the server runs, so `on_restart=true` records the
restore and the next startup applies it, before anything can open the target.

- **Request.** Under the membership fence and the target's lock: a `pending` receipt with its source
  pinned under its own operation id (`restore-intent-<id>`). The job returns a `DeferredJobCompletion`:
  the row stays `IN_PROGRESS` with `deferred_to`, and the drained restart is requested only after that
  row is written. A supersede (another `backup_id` with `on_restart`) inherits the displaced receipt's
  pins as `superseded_pin_ids`, retired only when the successor commits, and its rollback copy, both
  only from its own repository (`rollbackCopyToInherit`): pins in another lapse with the receipt.
- **Job ownership.** The receipt, not the row, decides the outcome. The boot sweep skips the job ids
  `recoverRestoresAtStartup` returns, as its last scan finds them owned, and every `deferred_to` row, while a receipt still owns them, and `settleAbandonedJob` skips a `deferred_to` row only while
  `restoreReceiptOwnsJob` finds a receipt that settles it (`receiptSettlesJob`, committed ones
  included), so a crash between receipt and row cannot strand a job. A `cancel` with Harper stopped (`cancelRestartRestoreOffline`) can reach neither
  the row nor a restart; it changes the files only, and the next boot's sweep settles the row as withdrawn, which it says only of a deferred row no receipt names, every receipt being readable.
  An interrupted archive restore's receipt settles no job, but the row's message comes from it
  (`interruptedArchiveRestoreJobs`): it refuses the operation run again, and only `resume` or `cancel` moves it.
- **A throwing receipt write or removal may have landed.** `writeFileDurably` renames and
  `removeFileDurably` unlinks before the directory flush, so after a throw the record re-read under the
  held lock decides (`writeReceiptReconciled`, `removeReceiptReconciled`, `runRestartAttempt`'s catch);
  a cancel names an unconfirmed removal in its `message`, since a power loss can bring that restore back.
  `failAttempt` never writes over a `committed` receipt.
- **Drain.** `bin/restart.ts` with `drain` runs `shutdownProcess(deadline)`, the path a SIGTERM takes,
  so main-thread components flush too (`threads.count=0`); the exit watchdog adds
  `threads.shutdownTimeout`.
- **Attempt.** Counted before any native work. Peers are re-checked under the fence (`terminal` if
  any). A `pending` receipt with `retain_previous` takes the pre-restore backup in the restore child
  (`createPreRestoreBackup`, the one backup allowed past the reservation; `pre_restore_for` lets a
  retry, or this attempt once its child fails after the manifest, adopt it) and pins it. Only the copy's
  own failure, a conflict aside, is terminal (`preRestoreBackupFailed`); a pin failure uses the budget. A
  staged archive's linked destination is refused before the copy, terminally (`assertStagedPartsUnlinked`). Then `applyProveAndCommit`, the step online and offline restores share,
  with the engine-lock probe on: it aborts only on a lock conflict, so a corrupt old directory stays
  replaceable.
- **Failure never exits.** The receipt keeps its error and the target stays blocked; the next restart
  or `resume` retries, and at `max_attempts` it is `terminal`. A `terminal` restart receipt, one whose
  marker shows destruction began, or one whose rollback copy has started but is not applied starts that boot in safe
  mode (`unpublishedRestoreBlocksComponents`): a component that opens RocksDB itself ignores the
  marker, and a write it makes after the copy would be replaced uncaptured by the next attempt. A
  marker alone never does: older versions leave one, and it blocks only its database.
  `cancel` removes a receipt, keeping marker and pins once destruction began (an unreadable one is then
  replaced by a `record_lost` terminal receipt, so safe mode holds); if this boot started without the
  database, it then restarts (`JobCompletion`) so the components that loaded without it load, as a
  withdrawn resume or supersede does, unless another restore would keep them off the next boot too
  (`restartAfterWithdrawal`). That hold is recorded, never inferred from `attempts` (an attempt
  can fail before counting): `recoverRestoresOnce` ends by publishing the receipts it left reserved as
  worker environment data, which job workers inherit and a relaunched process lacks (`restoreHeldAtBoot`).
  An online restore after which nothing keeps components off restarts too, published or failed (the
  error carries `afterRecorded`), since safe mode stays latched on every thread until a restart
  (`restoreSafeModeLifted`).

### Archive restores (`dataLayer/restoreArchive.ts`, `dataLayer/archiveStaging.ts`)

`restore_backup` with a `get_backup` archive writes the archive's bytes once: the upload is extracted as
it arrives into a staged part beside each destination (`` `restore`/<key>.staged/<id>/ `` next to the
database directory and next to each blob root), and installed by rename (harper#2639).

- **A joining node's archive is stamped before it is proven.** `restoreJoinSnapshot` passes `prove-staged` a
  join identity, and `stampSnapshotJoin` runs on the staged engine part before the generation stamp, so the
  proof and the swap see the database the node will open. The proof's own walks of every row and retained
  log entry then refuse an origin id the joining node takes or the copy has no name for
  (`joinedOriginIdCheck`), after the replay, so an id only the log carried is seen as the row it became. A
  refusal answers 409 with nothing at the destination. Its interrupted restore is finished only by the same join, which the receipt's `restored_from` names. No operation carries the identity (harper#5119).
- **The staged proof precedes destruction.** `prove-staged` runs the restore proof against the staged
  parts while the target serves: blob references resolve through `databasePaths` set to the staged
  roots, so replay and `assessBlobReferences` never touch the live ones, and every opened store is read
  to its end, since the blob assessment reads only primary stores and a block is checksummed only when
  read; a column family no table opens is opened by name and read too. The swap renames only a `proven`
  record's parts, after rechecking each destination against current configuration. The check after it
  is not a second proof: `assertStagedSwapInstalled` stats every recorded part, independently of the
  swap's loop, and fails unless each destination is the recorded directory (the receipt's
  `installed_parts`); then the engine's stamped generation is compared.
- **The swap table is decided from the disk.** Per part, whether the staged directory, the destination
  and `previous/` exist, and whether the destination is the staged directory's recorded inode, decide
  the action (`partAction`); a retry after any crash, on any route, runs the same table, and every
  other combination fails closed. Each entry is read as the rename meets it (`lstat`): a link at a
  destination, live or dangling, is refused before anything is renamed (`unlinkedEntry`), since the
  rename would replace it and leave its target on the old files; at `previous/` only while the
  destination is present, so a swap stopped after moving a link aside still resumes. `previous/` sits in the part's own area so the move aside never
  crosses a filesystem; a part on another filesystem than its destination is refused, never copied. Destinations
  at or inside one another are refused too (`assertDestinationsApart`), as configured, by target and by entry: moving one
  aside would carry another's installed part, or a link to it, away after destruction began.
- **An engine-only archive is checked on both sides of the close (`isEngineOnly`).** Each proof
  replays over placeholder roots and reads the referenced files in the live roots (each header, and a
  compressed body in full, as any blob assessment does), so nothing the child runs (audit cleanup included) can remove a live
  file; replay must run, since a live database's records are mostly still in its logs. Only the engine
  part is staged and swapped. The second proof runs after the fence and before destruction, so a file
  it finds stays through the swap, and is skipped when the first found no reference; only a resume
  that finds the engine part already installed proves it there.
- **The blob id counter never falls below a restored reference.** `getNextFileId` seeds from the
  files in the roots, so a proof raises the `blob-file-id-floor` audit metadata to the highest id
  its records reference (`raiseBlobFileIdFloor`), and the seed takes the higher of the two.
- **Staging is owned by its receipt.** Until a receipt names an area, it is owned by its extraction (the
  lock), then by its job row: the extraction lock is released only after the row names the area
  (`stageArchive`'s `handOff`; a pull records its id on its own row), so an online stage refuses a second
  archive of the database while such a row is unfinished (`assertNoRestoreQueued`). An owner that dies is
  cleaned up on main: an exited thread's held extraction (`releaseExtractionOfExitedThread`) withdraws a
  row no worker was started for, so a late `START_JOB` is dropped (`withdrawUnstartedJob`), and a dead job
  worker's staging is removed before its row is settled (`settleAbandonedJob`), so the row refuses a retry
  meanwhile; a row refuses only while the area it names exists. After, only settle, cancel and the startup
  sweep do; a new restore over a non-terminal staged receipt is refused naming `resume`/`cancel`, so a
  successor never removes one. Nor does a resume: failing with nothing replaced, it keeps the receipt it
  resumed (`abandonOrRelease`), where a first attempt releases its own claim; with no marker that lasts
  until startup, which drops every such claim so an untouched database loads (`dropAbandonedClaim`). The sweep keeps every area a readable receipt names, as `staging_dir` or
  inherited in `superseded_staging_dirs`, and every area of a key whose receipt is unreadable, or that
  has a marker and no readable receipt. A serving thread removes an area one entry at a time
  (`rimrafSteadily`), holding the extraction lock until it is gone; a refused upload is answered without
  waiting for it. An offline archive restore's area, which nothing names while it is proven, is held
  by its process instead: that process holds `.restore-offline.lock` shared, and Harper's holds it
  exclusively from `initialize` to exit (`offlineRestoreLock.ts`), so the sweep never runs beside a live
  one and the kernel frees a dead one's hold, whatever became of its pid. On a filesystem without `flock` (the FUSE mounts behind Docker Desktop bind mounts) the binding's lock is a no-op, so the two are not kept apart there, as with Harper's other restore locks. A staged receipt is version 2,
  which an older Harper reads as unreadable, blocking the database rather than reading the area as a
  repository.
- **One extraction at a time** (`archiveExtractionLock.ts`), so a statfs sample excludes every earlier
  upload. The lock is a file linked into place whole, not an flock, which a deploy's worker restarts
  would strand on an HTTP worker. A stale lock is replaced (`takeOverStaleLock`), under an OS lock held
  only across synchronous code, by the contender's own, listing the stale owner's areas as `abandoned`
  until removed, so a dying contender strands no marker; a worker killed there blocks takeovers until
  restart. Startup removes a lock only if it still names the owner it read, under the same OS lock.
  Whoever finds a lock abandoned, or the main thread when the holder exits, removes each extraction's
  parts all or none, by whether a receipt names its engine area.
- **Quota charges** (`stagedSinceReport`): a `quota-status.json` under 5 minutes old is charged with
  every archive extracted since it measured: by its `staged.json` while staged, and once installed
  (live data) by that record renamed to `<staging id>.charge` in `` `restore` `` (`keepInstalledCharge`;
  a rename needs no space; if it fails the area stays, charging, until `sweepMayRemove` retries at
  startup). An unreadable record or charge refuses admission with 503 until its own time ages it out. A
  charge is the payload written under the quota root (`quota_bytes`), counted even with no fresh report
  (a later one can predate it) and with nothing off for the generation replaced, less what its samples
  (`quota_written`) show returned from `write()` (as XFS counts) by the measurement (`measuredAt` in
  the charge window, `updatedAt` less `QUOTA_REPORT_LAG_MS` if absent, else nothing). A record-less
  area charges files written since the measurement less `WRITE_SETTLE_MS` (`writtenSince`): mtime is
  stamped before allocation, and Harper sets none.

### Pulled archives: Harper writes a source's credentials to no durable record (`dataLayer/restorePull.ts`)

A `restore_backup_archive` `source` (harper#2639) is fetched by the job, so the request that carries its
credentials is queued; `system.hdb_job` persists a job's whole request and replicates it. What the
archive itself carries (manifest, entry names) is recorded as an upload's is, unscrubbed: a store
that echoes its bearer into the archive it serves gets it recorded (docs: backups/operations.md).

- **The durable request is built, not filtered.** `restoreBackupFromSource` copies `DURABLE_FIELDS`
  and the adapter's `persisted()` form (`archive_source`, descriptions only) into the job; a field
  added to a source cannot reach the row by omission. Clients cannot send `archive_source`.
- **The credential reaches one worker's spawn data, on main.** `executeJob` passes it to
  `startJobWorker`, which registers a workerData provider for that one options object and marks the
  worker `replaceable: false`; `startCopy` reuses options and gets none. So a pull asked of a worker
  thread is forwarded to main (`chooseOperation`). Job workers run with `autoRestart: false`, so a job
  that loses its worker is never re-run: `settleAbandonedJob` ends it as an `ERROR`. A copy that did run
  would fail closed in `stagePulledArchive`, never restoring the latest managed backup or re-fetching.
- **Every adapter fetches through `httpsGet`,** the S3 SDK included (a structural `requestHandler`), so
  the address policy, deadline and `AcquisitionScope` teardown have one owner. A failure is rebuilt by
  `sourceFailure` from the description and a status or fixed code: a store's or SDK's message can echo
  a signed URL.

## RocksDB managed backups: blob snapshots (`dataLayer/blobBackup.ts`)

`immutable_source` takes no management lock and creates no pin in the repository
(`withBackupRepositoryReadAccess`); its commit, or a claim that fails before marking its target, still tries to remove the pins it took over: the operator asserts nothing modifies it until the restore
finishes, and the marker's source line proves a rerun's ownership. rocksdb-js `backups.restore`
tolerates its shared `.backup.lock` only on `EROFS`. Delete and purge reconcile Harper's files even
after an engine failure.

File-backed blobs live in roots outside the RocksDB directory (`getBlobPathsForDatabaseName`), so the
engine's backup misses them; every backup operation handles them alongside (`exclude_blobs` opts out):

- **Managed backups** snapshot each root to `<backupDir>/blobs/<backupId>/<rootIndex>/<relpath>`, a
  full copy per backup, built in a `<backupId>.tmp` sibling and renamed. Complete blobs and abort
  markers are hard-linked (published blob paths are write-once), `.repair` temporaries are omitted,
  an incomplete blob becomes a PENDING (`0xfe`) marker, and one that vanished after classification an
  ERROR (`0xff`) marker, so a snapshot inode never changes as a live write finishes.
- **A managed restore refuses a linked blob root, live or dangling (`assertRestoreDestinationsUsable`)**,
  at admission and in the child's verify phase, before the marker: `restoreBlobSnapshot` replaces the
  root entry, leaving the link target's blobs behind. A live linked database directory is followed (the
  engine purges inside it); a destination resolving to no directory is refused, as it fails after the purge.
- **`get_backup`** appends the blobs under `blobs/<rootIndex>/<relpath>` through one assembly
  (`streamBackupArchive`), since `harper-backup.json` must be the first entry. It asks the binding for
  a plain tar, withholds its 1024-byte trailer (verified all-zero), appends with `tar-stream`, and
  gzips the result itself.
- **A consumer that aborts must tear the native producer down**, or the binding waits on an undrained
  tar forever, holding the snapshot open; the rejection handler destroys the native stream itself.
  **A native producer rejection must terminate both streams** with the original error.

**Every engine backup flushes first (`ENGINE_BACKUP_OPTIONS`).** The binding takes its default for
`flushBeforeBackup` from the handle `backup()` is called on. The root store has a WAL and the table
stores do not (`openRocksDatabase`), so the default skips the flush and the backup's table files lack
every unflushed write. Replay restores the logged ones. It cannot rebuild an eviction, so the backup
keeps the evicted record, the blob snapshot no longer has its blob, and restore refuses the backup.
`integrationTests/database/backup-flushes-table-stores.test.ts` enforces the flush. Three gaps
remain, none of them tested. A write that commits while the backup runs is subject to the skew
below. The binding copies the replay position (`txn.state`) after the table files, from a flush
listener that can still be running when the flush returns: a backup that copies it too early replays
the evicted record's put on restore
([harper#4507](https://github.com/HarperFast/harper/issues/4507)). And each transaction log has its
own `txn.state`, which a flush moves only to a position one of that log's commits recorded since the
database was opened. Replayed writes are not re-logged (`replayLogs`), and an eviction logs nothing
unless the table has a derived index (`stageDerivedIndexEviction`). So a database recovered by boot
or restore replay flushes without moving the position of any log that has had no commit since: its
backup's table files are current, but restore replays that log from where the recovery started and
brings back a record evicted since ([harper#4510](https://github.com/HarperFast/harper/pull/4510)).
One logged write before the backup moves its own log's position past the replayed entries: a local
write to an audited table covers locally written records, not ones in another origin's log.

**Completion manifest (`dataLayer/backupManifest.ts`).** The engine backup is visible before the blob
snapshot is copied, so `<backupDir>/manifests/<backupId>.json`, recording the blob policy, is written
atomically only after both phases are durable; a failed snapshot rolls the engine backup back. A
backup with no manifest is incomplete: `list_backups` hides it and `verify_backup`/`restore_backup`
reject it. Restore uses the manifest's `blobs` flag, not a snapshot directory's presence. An
engine-only backup or archive still records the source's `blob_root_count`, since its records address
those roots by index and nothing else in it says how many there were. The count is the layout the
producer reads from configuration (`engineOnlyRootCount`), not the highest `storageIndex` in the data:
a source whose `storage.blobPaths` was shortened can record a short count. A managed restore of it then
fails its proof naming the index after replacing the database; an archive restore fails before its
swap. An open handle's resolved roots would raise the count only for `get_backup`, whose archives
already prove before swapping. Admission refuses a higher count
than the target's before anything is replaced (`assertBlobSnapshotRestorable`, `admitManifest`, and
`verifyStagedSwap` again at apply). A recorded 0 is read as unknown: backups made before this say it. Engine/blob
point-in-time skew remains best-effort: blob writes are not frozen.

**Archive manifest (`dataLayer/backupArchiveManifest.ts`).** `harper-backup.json` is every
`get_backup` archive's **first** entry (a trailing one would cost inflating the whole `.tar.gz`), and
a completion manifest's optional `producer` block.

- **Compatibility is a capability list, not a version comparison.** A reader refuses any `requires`
  token outside `SUPPORTED_ARCHIVE_CAPABILITIES`; versions and the `source` block are provenance,
  **never** gated on. Submission and execution share `resolveCompleteBackup`, so an incompatible
  producer gets a 4xx before a job is queued.
- **`roles: null` means "not enumerated".** Enumeration reads the loaded `system` rather than calling
  `getDatabases()`, which offline would open and lock every database.
- **`archive_schema_version` is the major** a reader refuses when newer; `archive_schema_minor` is
  informational. A manifest with no `producer` block is accepted as unidentified; a malformed one is an
  error.
- **`accept_incompatible_backup`** waives only the newer-major refusal, never an unsupported token; the
  waiver is logged at `warn` and returned as `compatibility_waived`.

## Legacy SQL pre-fetch narrows only by top-level AND conjuncts (`dataLayer/SQLSearch.ts`)

The legacy executor loads each WHERE column into one row pool and lets its in-memory engine evaluate the
WHERE over it. `assertNoJavaScript` rejects any `sqlAst.JavaScript` node in the statement with a 400
`ClientError` before `_conditionsToFetchAttributeValues` can cast `node.right.value` into a `LogicValue`
or empty-table early returns skip compilation, and `isRefusal` preserves `ClientError` across every
stage wrapper. `_conditionsToFetchAttributeValues` may narrow a column's fetch only by a leaf of the top-level AND
chain, which every result row must satisfy; a predicate under `NOT` or inside another expression must
see every row (`NOT (c = 'alpha')` returned nothing, #1397 §D). Any `OR` or self-join disables
narrowing, since the maps are keyed by physical table. Under the default `auto` engine only queries
`sqlEngine` v2 rejects fall back here. Enforced by `unitTests/dataLayer/SQLSearch.test.js`,
`unitTests/sqlEngine/unsupportedConstructs.test.js` and `integrationTests/database/sql-not-predicate.test.ts`.

## SQL preserves sharding recovery refusals (`dataLayer/SQLSearch.ts`)

An incomplete owner must refuse owned misses and collection reads until its baseline is certified. SQL
fetch and result-stage wrappers, and `ResourceBridge.getRecords`, preserve `DatabaseShardingHeldError`
and `DATABASE_SHARDING_BLOCKED` with their 503 status, retryable flag and reason; a generic search
error would hide the operator action required. Exercised in `unitTests/resources/shardingBaseline.test.js`
and the Pro bootstrap suite.
