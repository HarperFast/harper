---
id: overview
title: Backups
sidebar_position: 10
sidebar_label: 'Overview'
---

<!-- Source: HarperFast/harper#1831 (RocksDB managed backup and restore operations) -->

Harper can back up and restore its databases natively. A RocksDB managed backup or snapshot download is a whole-database copy of authoritative state — all tables, the audit/transaction log, and file-backed blobs unless `exclude_blobs` is requested — so a restored database is a consistent point-in-time image, apart from changes that commit while the backup itself runs ([below](#how-managed-backups-work)). Local derived state, including full-text index files, is excluded and rebuilt after restore. LMDB `get_backup` is the exception: it streams only the `.mdb` file, can stream a subset of tables (including the audit store only when requested), and leaves external blob files to a separate, coordinated backup.

Two complementary mechanisms are available:

- **Managed backups** <VersionBadge version="v5.2.0" /> <EngineBadge engines="RocksDB" /> — incremental, verifiable backups kept in a server-side repository. Harper creates, lists, verifies, deletes, purges, and restores them through the [backup operations](./operations.md).
- **Snapshot download** <EngineBadge engines="RocksDB, LMDB" /> — [`get_backup`](./operations.md#get_backup) streams a RocksDB archive or an LMDB `.mdb` file over HTTP for storage off-host, with no server-side artifact.

Every backup operation is available through the [Operations API](../operations-api/overview.md) and as a [CLI command](./operations.md#running-backup-operations-from-the-cli) under the same operation name.

## How managed backups work

Managed backups use the RocksDB backup engine. Each backup is a directory under the configured backup root ([`storage.backupPath`](../configuration/options.md#storage), default `<rootPath>/backup`), with one subdirectory per database. Because RocksDB data files are immutable once written, backups in the same location share unchanged files: the first backup copies the whole database, and each subsequent backup only copies what changed since the last one. Shared files are reference-counted, so deleting a backup only removes files no remaining backup references.

Every managed backup includes the database's transaction log — so a restored database keeps its `read_audit_log` history as of the backup point — and, for a database with file-backed blobs, a snapshot of those blobs (skip it with `exclude_blobs`).

<VersionBadge type="changed" version="v5.4.2" /> A backup first writes each table's buffered changes to its data files, so the copied data files hold the changes committed before that flush began. That includes record evictions, which a restore cannot rebuild from the transaction log. `get_backup` does the same before it streams a RocksDB archive. A managed backup counts the buffered data in the free space it requires before it starts.

Blobs are copied after the data files, so a record evicted after the flush began can still be in the backup without its blob. [`restore_backup`](./operations.md#restore_backup) detects this after it has replaced the database and before it publishes the restored one. In rare timing the same can happen to a record evicted shortly before the backup ([harper#4507](https://github.com/HarperFast/harper/issues/4507)).

It also happens to a record evicted from a database that Harper recovered by replaying its transaction log when it opened, for example at startup after a crash or after a restore, and that has had no write since. The backup's data files are current, but it records a replay position from before that recovery, so a restore replays the evicted record's write. [`verify_backup`](./operations.md#verify_backup) does not detect this. Before taking the backup, write any record to a table in that database that has the [transaction log enabled](../database/transaction.md#enabling-the-transaction-log-per-table) (the default). That covers records written on this node. A record this node received by replication is in its origin node's log, whose position moves when the next write from that node arrives.

Each backup copies the transaction-log snapshot. Blob snapshots use hard links when supported on the same filesystem, and copy the files otherwise. Measure physical repository growth over successive backups, including the log copies and blob snapshots. Exports that do not preserve file sharing require space for the full materialized copies.

The long-running operations (`create_backup`, `verify_backup`, `restore_backup`) run as background [jobs](../operations-api/operations.md#jobs) when invoked through a running server: the operation returns a `job_id` immediately, and [`get_job`](../operations-api/operations.md#get_job) reports the outcome.

## Online and offline

Backup operations work whether or not Harper is running. Invoked from the CLI while the server is running, the operation is forwarded to the server; while the server is stopped, the command operates directly on the database and backup files. `get_backup` is the exception — it streams from a running server and has no offline form. A CLI target, set with `target=`, an environment variable or `harper login`, changes this; see [running backup operations from the CLI](./operations.md#running-backup-operations-from-the-cli).

The offline path matters for restore. RocksDB is single-writer, so an in-place restore requires the database to be fully closed first. A running Harper server can close its own worker threads' handles, but it cannot close a handle held by a loaded component, nor stop the `system` database it depends on to run. The `system` database can only be restored with the server stopped. A database a component holds can be restored with the server stopped, or, as of v5.5.0, at the next startup, before components load. See ["when can a database be restored"](#when-can-a-database-be-restored) below.

## Limitations

- **Managed backups require the RocksDB storage engine.** For LMDB databases, use [`get_backup`](./operations.md#get_backup) or [volume snapshots](../cli/commands.md#how-backups-work).
- **Whole-database granularity.** There is no per-table backup or restore. The exception is `get_backup` on LMDB, which can stream selected tables; a table-filtered download includes the audit store only with `include_audit`.
- **One storage root per database.** Backup is rejected if the database's tables resolve to multiple storage roots. A custom database-level `storage.path`, or per-table paths that still resolve to a single root, are supported.
- **Backups live on the node that created them.** The backup repository is a local directory. RocksDB shares files across backup IDs (a backup ID is not a self-contained folder), so disaster-recovery copies must take the entire per-database repository — `<backupPath>/<database>` — not an individual backup, and must do so while no backup operation is running, or from an atomic filesystem snapshot. A live recursive copy can race `create_backup`/`delete_backup`/`purge_backups` and produce an unrestorable copy. Alternatively, use `get_backup` to pull a snapshot from a running server.
- **`get_backup` always streams the current state.** It cannot download a historical managed backup; to move a retained backup off-host, copy its whole per-database repository as above.
- **A restore is a point-in-time rollback.** <VersionBadge type="changed" version="v5.4.0" /> A restore refuses to run on a node that has replication peers. Remove the node's peers before restoring, and add fresh ones afterwards; see [restoring in a replicated cluster](/learn/administration/backup-and-recovery#restoring-in-a-replicated-cluster).
- **Full-text indexes rebuild locally after restore.** Ordinary table reads remain available. Writes can receive retryable `DERIVED_INDEX_LAGGING` responses while replay catches up after a long rebuild; see [write backpressure](../full-text-search/overview.md#write-backpressure). While the rebuild is active, full-text requests return `503` with `code: "INDEX_REBUILDING"` and `retryable: true`; branch on the code because other `503` responses are not necessarily rebuilds.
- **Vector indexes rebuild locally after restore.** <VersionBadge type="changed" version="v5.4.0" /> An HNSW index that keeps its graph in a native index file (the default on an audited table) is restored without that file, since backups do not contain it. It rebuilds from the restored records when the database loads; until the rebuild finishes, vector searches on that index return `503`.
- **A restore checks the backup before it deletes anything.** <VersionBadge type="changed" version="v5.4.0" /> A backup with a corrupt database file, or one this version of Harper cannot read, is refused and the database is left as it was (a database an earlier restore left incomplete stays blocked). The check reads the whole backup, which adds to how long an online restore keeps the database unavailable. Before it publishes, the restore also proves the restored database: its transaction log replays completely, every record decodes and every referenced blob file is present. Blob file contents are not checksummed. See [`restore_backup`](./operations.md#restore_backup).
- **An interrupted restore leaves the database as it was, restored, or blocked.** <VersionBadge type="changed" version="v5.4.0" /> A restore that stopped before replacing anything is discarded at the next start, and one that was proven before the crash is finished. One interrupted while replacing the database's files leaves it marked as incompletely restored; Harper skips loading it and logs an incomplete-restore error. Rerun `restore_backup` for the same database and `backup_id` to recover; do not load or hand-repair the directory. See [if a restore is interrupted](./operations.md#if-a-restore-is-interrupted).

### When can a database be restored?

An in-place restore purges and rewrites the database's files, which requires the database to be fully closed first. Whether a restore can run online depends on what is holding the database open:

| Database                                           | Online `restore_backup` (server running) | `on_restart: true` (server running) | Offline `harper restore_backup` (server stopped) |
| -------------------------------------------------- | ---------------------------------------- | ----------------------------------- | ------------------------------------------------ |
| A user database not opened by any loaded component | Yes — restored in place                  | Yes, but restarts Harper            | Yes                                              |
| A user database that a loaded component keeps open | No — the job ends in `ERROR`             | Yes — restored at the next startup  | Yes                                              |
| The `system` database                              | No — rejected up front                   | No — rejected up front              | Yes                                              |

- **Online** works only when no loaded component is holding the database open. Because `restore_backup` runs as a background job, the request returns a `job_id` first; if a component is holding the database open, the check fails inside the job, so the job ends in `ERROR` (surfaced by [`get_job`](../operations-api/operations.md#get_job)) with a message telling you to pass `on_restart: true` or restore offline — Harper cannot force a component's handles closed while the server is running, and restoring under an open instance would corrupt it. (Harper does not track which component uses which database, so it cannot selectively stop one; it can only detect that the database is still open.) The `system` database is rejected up front, before a job is created.
- **At the next startup** <VersionBadge version="v5.5.0" /> — `restore_backup` with `on_restart: true` records the restore and restarts Harper, which applies it before any component loads, so it works for a database a component keeps open without stopping the server by hand. Its job stays `IN_PROGRESS` until the startup finishes it, and by default the startup first takes a backup of the database it replaces. See [restoring at the next startup](./operations.md#restoring-at-the-next-startup).
- **Offline** — the same [`restore_backup`](./operations.md#restore_backup) command run from the CLI with the server stopped — works for any database, because no components are loaded and nothing holds it open. This is the required path for the `system` database.

To restore into a new database instead of overwriting the source, pass `target_database` to `restore_backup`. As of v5.4.0 this works with the server running; before v5.4.0 it required the CLI with the server stopped.

## Example: incremental backups and restore

Create a managed backup of the `data` database (the default):

```bash
harper create_backup database=data
```

Later backups share unchanged RocksDB data files, while transaction-log copies and blob snapshots have their own storage cost; see [how managed backups work](#how-managed-backups-work). Schedule `create_backup` as often as your recovery point requires, and manage retention with `purge_backups`:

```bash
harper purge_backups database=data keep_count=7
```

List the backups to find the one to restore:

```bash
harper list_backups database=data
```

Restore the latest backup, or pass `backup_id=<id>` for an earlier one:

```bash
harper restore_backup database=data
```

With the server running, this restores the database in place — Harper closes the database across its worker threads, checks the backup, restores it, and reloads it — as long as nothing is holding the database open (see [when can a database be restored?](#when-can-a-database-be-restored)). For a database a component keeps open, add `on_restart=true` to restore it at the next startup. With the server stopped, the same command restores the files directly and works for any database.

## Example: download a snapshot and restore it manually

`get_backup` streams a full snapshot of a database from a running server — local or remote — which makes it the simplest way to keep backups off-host. Because it can stream from a remote `target`, it also doubles as a way to **clone** a database from another node onto this one: pull the snapshot with `target=<url>`, then restore it locally as shown below. What it streams depends on the storage engine, so the manual restore differs too. The examples below use the `data` database and the default storage path ([`storage.path`](../configuration/options.md#storage), default `<rootPath>/database`).

### RocksDB <EngineBadge engines="RocksDB" />

For a RocksDB database the stream is a `tar` archive, gzipped by default. It contains the database's current state — all tables, the transaction log, and, for a database with file-backed blobs, a `blobs/<rootIndex>/...` tree for each blob root (pass `exclude_blobs=true` to omit them):

```bash
harper get_backup database=data out=./data.tar.gz
# or read the snapshot from another node, still writing it to a file here
harper get_backup database=data target=https://node-2.example.com:9925 out=./data.tar.gz
```

As of v5.5.0, `restore_backup` restores this archive itself, blobs included, with the server running or stopped: `harper restore_backup database=data file=./data.tar.gz`. See [restoring a `get_backup` archive](./operations.md#restoring-a-get_backup-archive). The manual steps below remain for older versions.

**If the database has no file-backed blobs,** the archive extracts into a directory that opens directly as a RocksDB database. Stop Harper, replace the database's directory under the storage path with the extracted archive, and start Harper again:

Before v5.4.0, `harper stop` returns before Harper finishes closing databases, so the procedures below capture its PID and wait for the process to exit before changing files. From v5.4.0, [`harper stop`](../cli/commands.md#harper-stop) waits for the exit itself, and the loop still covers the cases where it gives up while Harper is running or finds no process to stop.

```bash
HARPER_PID=$(cat ~/hdb/hdb.pid)
harper stop
while kill -0 "$HARPER_PID" 2>/dev/null; do sleep 1; done
mv ~/hdb/database/data ~/hdb/database/data.old # optional: keep a copy of the previous database
mkdir -p ~/hdb/database/data
tar -xzf data.tar.gz -C ~/hdb/database/data
harper start
```

**If the database has file-backed blobs,** the RocksDB files and the `blobs/` tree restore to different locations: the RocksDB files into the database directory, and each `blobs/<rootIndex>/...` tree into its blob root (by default `<rootPath>/blobs/<database>`, or the paths configured in [`storage.blobPaths`](../configuration/options.md#storage); the archive's `blobs/README.md` lists the index-to-path mapping). Extracting the whole archive into the database directory would bury the blobs where the engine can't find them, silently losing blob data. Restore the two parts separately:

```bash
HARPER_PID=$(cat ~/hdb/hdb.pid)
harper stop
while kill -0 "$HARPER_PID" 2>/dev/null; do sleep 1; done
# 1. RocksDB files -> database directory (exclude the blobs tree)
mv ~/hdb/database/data ~/hdb/database/data.old # optional: keep a copy of the previous database
mkdir -p ~/hdb/database/data
tar -xzf data.tar.gz -C ~/hdb/database/data --exclude='blobs' --exclude='blobs/*'
# 2. each blobs/<rootIndex>/ -> its blob root (index 0 shown; repeat per root)
mkdir -p ~/hdb/blobs/data
tar -xzf data.tar.gz -C ~/hdb/blobs/data --strip-components=2 blobs/0
harper start
```

The target node must have at least as many blob roots configured as the snapshot captured — blob references store their root index, so a missing root leaves those blobs unresolved. For anything beyond the simplest single-root case, prefer [managed backups](#example-incremental-backups-and-restore): `restore_backup` restores the RocksDB files and every blob root automatically.

### LMDB <EngineBadge engines="LMDB" />

:::warning
This stream does not include external blob files. For LMDB databases with file-backed blobs, use a coordinated filesystem or volume backup of the `.mdb` file and every configured blob root with Harper stopped. Restore that matching set and validate blob reads before serving traffic; restoring the `.mdb` file alone leaves its external blob references unresolved if the source files are lost.
:::

For an LMDB database the stream is the database's single `.mdb` file:

```bash
harper get_backup database=data out=./data.mdb
# or pull from another instance
harper get_backup database=data target=https://node-2.example.com:9925 out=./data.mdb
```

To restore it, stop Harper, replace the database's `.mdb` file under the storage path (`<storage.path>/<database>.mdb`) with the downloaded file, and start Harper again:

```bash
HARPER_PID=$(cat ~/hdb/hdb.pid)
harper stop
while kill -0 "$HARPER_PID" 2>/dev/null; do sleep 1; done
mv ~/hdb/database/data.mdb ~/hdb/database/data.mdb.old # optional: keep a copy of the previous database
cp data.mdb ~/hdb/database/data.mdb
harper start
```
