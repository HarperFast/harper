---
id: operations
title: Backup Operations
sidebar_position: 20
sidebar_label: 'Operations'
---

<!-- Source: HarperFast/harper#1831 (RocksDB managed backup and restore operations) -->

Operations for backing up and restoring databases. For how the backup system works, its limitations, and worked examples, see the [Backups Overview](./overview.md).

All backup operations require a `super_user` role when invoked through a running server; run offline (from the CLI with the server stopped), they are governed by filesystem permissions instead. All accept a `database` parameter that defaults to `data`. The engine badge on each operation indicates which storage engines support it: the managed-backup operations require RocksDB, while `get_backup` works with both RocksDB and LMDB.

| Operation                                         | Description                                                                  | Role Required |
| ------------------------------------------------- | ---------------------------------------------------------------------------- | ------------- |
| [`create_backup`](#create_backup)                 | Creates a managed, incremental directory backup of a database (job)          | super_user    |
| [`list_backups`](#list_backups)                   | Lists the managed backups for a database                                     | super_user    |
| [`verify_backup`](#verify_backup)                 | Verifies a managed backup's integrity (job)                                  | super_user    |
| [`delete_backup`](#delete_backup)                 | Deletes a single managed backup                                              | super_user    |
| [`purge_backups`](#purge_backups)                 | Deletes all but the newest `keep_count` managed backups                      | super_user    |
| [`restore_backup`](#restore_backup)               | Restores a database from a managed backup or a `get_backup` archive (job)    | super_user    |
| [`get_backup`](#get_backup)                       | Streams a full snapshot of a database in the response for download           | super_user    |
| [`export_backup_archive`](#export_backup_archive) | Sends a full snapshot of a database to Amazon S3 or Azure Blob Storage (job) | super_user    |

## Running backup operations from the CLI

Every operation on this page can be run from the CLI under its operation name, for example `harper create_backup database=data`. When Harper is running, the CLI forwards the operation to the server; when it is stopped, the command operates directly on the database and backup files. `get_backup` and `export_backup_archive` are the exceptions — they stream from a running server and have no offline form.

Like any [CLI operation](../cli/operations-api-commands.md), backup commands also accept a remote `target=<url>` to run against another instance instead of the local one (see [Remote Operations](../cli/overview.md#remote-operations)). With a remote target the operation is always forwarded — there is no offline path.

A target set with `HARPER_CLI_TARGET` or `CLI_TARGET` is always forwarded too, including one that `harper login` added to a `.env` file. `harper logout` does not remove a `.env` entry, so delete that line to run commands offline.

A target saved by `harper login` is also forwarded, with one exception. If the saved target is a loopback address (`localhost`, `127.x` or `::1`) and the local server is stopped:

- `create_backup`, `list_backups` and `verify_backup` run offline against this installation's files.
- `restore_backup`, `delete_backup` and `purge_backups` fail without changing anything, because a loopback address can belong to a different instance, such as an SSH tunnel, a container or another local install.

To run one of the failing commands on this installation's files, first run `harper logout <target>`, which also removes that saved login. To run it on the saved target, pass `target=<url>`.

Offline invocation matters most for restore: an in-place `restore_backup` of the `system` database must be run with the server stopped. A database a loaded component keeps open can be restored with the server stopped, or, as of v5.5.0, with the server running through [`on_restart`](#restoring-at-the-next-startup), which applies it at the next startup. See ["when can a database be restored"](./overview.md#when-can-a-database-be-restored).

## `create_backup`

<VersionBadge version="v5.2.0" /> <EngineBadge engines="RocksDB" />

Creates an incremental directory backup of the database under the configured backup root ([`storage.backupPath`](../configuration/options.md#storage), default `<rootPath>/backup`). Through a running server this runs as a background [job](../operations-api/operations.md#jobs): the operation returns a `job_id` immediately, and [`get_job`](../operations-api/operations.md#get_job) reports the outcome including the new `backup_id`, `size`, and `timestamp`.

Backups of the same database share unchanged RocksDB data files within the repository. Each backup also copies the transaction-log snapshot. Blob snapshots use hard links when the source and destination filesystem support them, and copy the files otherwise. Pass `exclude_blobs: true` to skip the blob snapshot. Measure physical repository growth to plan capacity, and use [`purge_backups`](#purge_backups) to manage retention.

```json
{ "operation": "create_backup", "database": "data" }
```

```bash
harper create_backup database=data
```

## `list_backups`

<VersionBadge version="v5.2.0" /> <EngineBadge engines="RocksDB" />

Returns the managed backups for a database, each with:

- `backup_id` — the monotonic integer identifier.
- `timestamp` — creation time in seconds since the epoch.
- `size` — bytes of the backup's RocksDB file payloads.
- `file_count` — number of RocksDB files (some are shared across backups).

`size` and `file_count` come from the RocksDB backup engine and exclude the transaction-log and blob snapshots, so they undercount the repository's true on-disk footprint. Returns an empty array if no backups have been created yet.

```json
{ "operation": "list_backups", "database": "data" }
```

```bash
harper list_backups database=data
```

## `verify_backup`

<VersionBadge version="v5.2.0" /> <EngineBadge engines="RocksDB" />

Verifies a managed backup. `backup_id` is required.

- **RocksDB files:** checks file sizes and, when `verify_checksum` is `true`, checksums. Checksum verification takes longer.
- **Tables:** <VersionBadge version="v5.4.0" /> opens each table file and reads every table, so a backup this version of Harper cannot read, such as one with a newer table format, fails verification as it would fail a restore.
- **Transaction log:** always checks the snapshot's framing.
- **Blob snapshot:** checks that a snapshot is present if the backup recorded blobs. A missing snapshot fails verification. Individual blob sizes, checksums, and readability are not checked, so damaged blob contents can pass verification.

Through a running server, verification runs as a background [job](../operations-api/operations.md#jobs). Poll `get_job` for its result. As of v5.4.0, verification runs in a separate process, and only one restore or verification runs at a time on an instance; another one fails with status code 409 until it finishes.

```json
{ "operation": "verify_backup", "database": "data", "backup_id": 1, "verify_checksum": true }
```

```bash
harper verify_backup database=data backup_id=1 verify_checksum=true
```

## `delete_backup`

<VersionBadge version="v5.2.0" /> <EngineBadge engines="RocksDB" />

Deletes a single managed backup. Files shared with other backups are reference-counted and removed only when no remaining backup references them. `backup_id` is required.

```json
{ "operation": "delete_backup", "database": "data", "backup_id": 1 }
```

```bash
harper delete_backup database=data backup_id=1
```

## `purge_backups`

<VersionBadge version="v5.2.0" /> <EngineBadge engines="RocksDB" />

Deletes all but the newest `keep_count` managed backups, returning the number `deleted` and the number `remaining`.

```json
{ "operation": "purge_backups", "database": "data", "keep_count": 3 }
```

```bash
harper purge_backups database=data keep_count=3
```

## `restore_backup`

<VersionBadge version="v5.2.0" /> <VersionBadge type="changed" version="v5.4.0" /> <EngineBadge engines="RocksDB" />

Restores a database in place from a managed backup. `backup_id` defaults to the latest backup. The audit/transaction log is restored alongside the data, and — for a database with file-backed blobs — the blob roots are purged and rewritten from the backup's blob snapshot.

Through a running server this runs as a background [job](../operations-api/operations.md#jobs): Harper closes the database across all worker threads, checks the backup, restores it, and reloads it. As of v5.4.0, the check and the restore run in a separate process, and only one restore or [verification](#verify_backup) runs at a time on an instance; another one fails with status code 409 until it finishes. This works only when no loaded component is holding the database open — if one does, the job ends in `ERROR` (surfaced by [`get_job`](../operations-api/operations.md#get_job)) telling you to pass `on_restart: true` or restore offline. As of v5.5.0, [`on_restart: true`](#restoring-at-the-next-startup) restores such a database at the next startup, before any component loads. Restoring the `system` database is rejected up front, before a job is created. It requires running the command from the CLI with the server stopped. See [when can a database be restored?](./overview.md#when-can-a-database-be-restored)

| Parameter                    | Description                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| ---------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `backup_id`                  | The backup to restore. Defaults to the latest.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `target_database`            | Restore into a separate, new database instead of overwriting the source. The target must not exist, or must be an empty directory; as of v5.5.0 its blob paths must be empty too when the backup restores blobs. As of v5.4.0 this works with the server running too: the source stays online, and the new database loads on every thread when the restore publishes.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `allow_engine_only`          | <VersionBadge version="v5.3.0" /> Default `false`. Permits restoring a backup created with `exclude_blobs: true`; without it that restore is refused, including with `target_database`. Enabling it accepts the risk that restored records reference missing or unrelated blob files; recover and validate those blobs separately. As of v5.5.0, a blob written after the restore never reuses a file a restored record references, and a backup records how many blob paths its database had: restoring one made on v5.5.0 or later to an instance with fewer [`storage.blobPaths`](../configuration/options.md#storage) entries is refused before anything is replaced. A blob path removed from the source's configuration before the backup may not be counted; a restore of a record stored under it then fails naming the blob path index, after a managed restore has replaced the database (an archive restore fails before its swap). |
| `accept_incompatible_backup` | <VersionBadge version="v5.4.0" /> Restore a backup taken by a newer version of Harper whose archive manifest major is higher than this version understands. What it waived is logged and returned as `compatibility_waived`. A capability this version lacks is still refused.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `accept_unverified_blobs`    | <VersionBadge version="v5.4.0" /> Publish the restore even if records reference blob files the backup does not contain. The result reports `blob_integrity: unverified`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `immutable_source`           | <VersionBadge version="v5.4.0" /> Restore from a repository Harper cannot write to, such as a read-only mount, without locking or pinning it. Use it only if nothing can modify the repository until the restore finishes.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `on_restart`                 | <VersionBadge version="v5.5.0" /> Default `false`. Record the restore and restart Harper, which applies it at startup before any component loads. For a database a loaded component keeps open. Cannot be combined with `target_database` or `immutable_source`. See [restoring at the next startup](#restoring-at-the-next-startup).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `retain_previous`            | <VersionBadge version="v5.5.0" /> Only with `on_restart`. Default `true`. Before replacing the database, the startup takes a managed backup of it as it is, so the restore can be rolled back. `false` replaces it without one.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `resume`                     | <VersionBadge version="v5.5.0" /> Run a pending or stopped restart restore again, with the options it was requested with and its attempt count reset, and restart Harper. Takes only `database`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `cancel`                     | <VersionBadge version="v5.5.0" /> Withdraw a pending or stopped restart restore. Takes only `database`. Works with Harper stopped too.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `file`                       | <VersionBadge version="v5.5.0" /> CLI only. Restore the `get_backup` archive at this path instead of a managed backup. See [restoring a `get_backup` archive](#restoring-a-get_backup-archive).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `payload`                    | <VersionBadge version="v5.5.0" /> The archive as the last part of a `multipart/form-data` request to `restore_backup_archive`, which is what `file` sends. `restore_backup` refuses it.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `sha256`                     | <VersionBadge version="v5.5.0" /> With an archive only. The archive's expected sha256, as 64 hexadecimal characters; a different archive is refused before anything is queued. A request that sends no archive checks nothing against it, so `sha256` there is refused with status code 400.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |

```json
{ "operation": "restore_backup", "database": "data", "backup_id": 1 }
```

```bash
harper restore_backup database=data backup_id=1
# restore into a new database instead of overwriting the source
harper restore_backup database=data backup_id=1 target_database=data_restored
```

As of v5.3.1, subscriptions opened before a restore do not carry over to the restored data. When Harper reloads the database, each one ends, and its last message is a `DatabaseGenerationChangedError` (status code 409, code `DATABASE_GENERATION_CHANGED`). Resubscribe to resynchronize against the restored state. A restore that fails before it changes anything reloads the database as it was; those subscriptions end instead with a retryable `DatabaseClosingError` (status code 503, code `DATABASE_CLOSING`); resubscribe to continue.

### What a restore checks

As of v5.4.0, a restore checks the backup before it deletes anything. It verifies the checksum of every database file in the backup (not blob files), checks the backup's transaction logs, and opens each of its table files to confirm this version of Harper can read their format and compression. For a backup that captured blobs, it also checks that the blob snapshot is present. A backup that fails any of these is refused: the restore fails with an error saying it did not modify the database, followed by the cause, and the database keeps its data and its blobs. A rerun over an earlier restore that did not finish is the exception: that database is already incomplete, so it stays blocked until a restore succeeds, and the error says so.

The pre-copy check reads the whole backup once before the restore copies it, so a restore takes longer than before but needs no extra disk space. Through a running server, the check runs after the database is closed, so the database is unavailable while the backup is checked as well as while it is copied. Writes during that time fail, as they do for the rest of the restore, rather than succeeding and then being lost.

After the files are replaced, and before the restored database is published, the restore also proves it. The transaction log replays completely, with no skipped entry, torn transaction or corrupt frame. Every record decodes. Every file-backed blob a record references is present and the size the record declares, or is a capture marker the backup recorded for a blob that was still being written; the result reports `blob_integrity: unverified` when any marker was accepted. A reference to a blob the backup does not contain fails the proof unless `accept_unverified_blobs` is set. A restore that fails this proof is not published: the database stays blocked until a restore from a sound backup succeeds.

<details>
<summary>Before v5.4.0</summary>

Previously the restore deleted the database first, so a backup this version could not read, such as one taken by a newer version of Harper, destroyed the database it was meant to restore. Blob files were not checked at all, and `target_database` was refused while the server was running.

</details>

### If a restore is interrupted

As of v5.4.0, every restore records its decision on disk before it changes anything, does the work in a separate process, and publishes the restored database only after that process has proven it. A crash at any point leaves one of three states:

- **The database as it was**, if the restore stopped before it replaced anything. The next start discards the unfinished restore and loads the database normally.
- **The restored database**, if the restore was proven before the crash. The next start, or the next `restore_backup` of that database, finishes publishing it without repeating the work.
- **A blocked database**, if the restore stopped while replacing files. Harper refuses to load it and logs an incomplete-restore error. Recover by rerunning `restore_backup` for the same database and backup; do not try to load or hand-repair the directory. A backup the interrupted restore was using stays protected from `delete_backup` and `purge_backups` until a restore succeeds, unless the restore used `immutable_source`, which pins nothing. As of v5.5.0, a rerun with `immutable_source` keeps protecting the backups earlier attempts were using, and when a rerun succeeds Harper removes their protection from the repository, `immutable_source` included. If Harper cannot remove a protection file, for example on a read-only repository, it logs an error, and that backup is protected again while any later restore of the database is running or stopped. A restore over a database whose drop did not finish fails with status code 409 and asks you to retry `drop_database` first.

### Replication peers

As of v5.4.0, a restore refuses to run on a node that has replication peers, whether from `system.hdb_nodes` or `replication.routes`, because replication would either undo the restore or spread it to the cluster. Through a running server the job ends in `ERROR`, with a message naming the peers; offline the command fails with the same message. Peers count even when replication to them is blocked by the network. Restore on a standalone node, then add fresh peers. While a restore runs, operations that add a peer, such as `add_node` or a `set_configuration` that sets replication routes, fail with status code 409. An offline restore of the `system` database checks only `replication.routes`, since it replaces the node list itself.

### Restoring at the next startup

<VersionBadge version="v5.5.0" />

Harper cannot close a database that a loaded component keeps open, so an ordinary restore of it fails while the server runs. With `on_restart: true`, the restore is recorded and Harper restarts, and the startup applies it before any component loads:

```json
{ "operation": "restore_backup", "database": "data", "backup_id": 3, "on_restart": true }
```

```bash
harper restore_backup database=data backup_id=3 on_restart=true
```

The request selects the backup and checks that it is complete, records the restore, and then restarts Harper, which shuts down as it does on SIGTERM (bounded by [`threads.shutdownTimeout`](../configuration/options.md#shutting-down-on-a-termination-signal)). Until the restart, threads that already have the database open keep serving it. The startup checks, applies and proves the backup as every restore does ([what a restore checks](#what-a-restore-checks)), then loads the database and the components. From the restart until the restore publishes, the database is not loaded, and operations such as `drop_database`, `create_backup` and `get_backup` on it fail with status code 409 naming the restore.

`on_restart` works for any user database, and restarts Harper even when nothing holds the database open, so use an ordinary restore for a database no component opens. It cannot be combined with `target_database`, since a new database is never held by a component and restores online, or with `immutable_source`, since a restart restore keeps its source protected from deletion until it publishes. The `system` database still needs the offline CLI. If another restore, a drop, or a database open holds the database when the request is recorded, the job ends in `ERROR` without restarting Harper; retry once that finishes.

#### The job

`get_job` reports the job as `IN_PROGRESS` with `deferred_to: "restore-intent"` from the moment the restore is recorded until a startup settles it, across the restart; its `result` names the `database`, `backup_id` and the restore's `operation_id`. Once the restore publishes, the job is `COMPLETE` and its `result` is that of an ordinary restore, plus `pre_restore_backup_id` when a pre-restore backup was taken, or `retain_previous: false`. The job ends in `ERROR` when the restore stops after its last attempt, is cancelled, or is replaced by another request. An attempt that fails but will be retried does not change the job; `hdb.log` records it at error level as `Attempt <n> of 3 to restore '<database>' failed (<reason>)`.

If the job's record cannot be updated to show the deferral, the job fails and the restore is withdrawn, so it does not run at some later, unrelated restart. If Harper cannot withdraw it within about 10 seconds, it logs an error naming `restore_backup cancel=true`; run that before the next restart.

#### The pre-restore backup

Unless `retain_previous` is `false`, the startup first takes a managed backup of the database as it is, blob files included, and then replaces it. The result reports its id as `pre_restore_backup_id`. It is protected from `delete_backup` and `purge_backups` until the restore publishes, and is then an ordinary managed backup: restore it to roll back.

- **Space.** When the backup root lacks room for it, the request's job ends in `ERROR` without restarting Harper; free space, or pass `retain_previous: false`.
- **A database that cannot be backed up.** A backup refused because another restore or backup holds what it needs counts as a failed attempt and is retried at the next restart. Any other failure to take the backup, such as a live database that cannot be read, stops the restore at once, without retrying, and its error suggests requesting it again with `retain_previous: false`. A backup that completed before its process failed is kept and used, and the restore carries on. A completed backup that is deleted before Harper protects it, or that Harper then fails to protect, counts as a failed attempt instead: the job stays `IN_PROGRESS` and the restore is retried at the next restart.
- **No backup is taken** when the database does not exist yet or an earlier restore left it incomplete. A request that replaces a pending restore keeps the pre-restore backup that one already took instead of taking another, unless the backup root has changed since; it then takes its own.

#### Failed attempts

A startup that cannot apply the restore records the error, leaves the database unloaded, and tries again at the next restart, up to 3 attempts. After the third, or at once if the node has [replication peers](#replication-peers) or the backup has more blob roots than this start's [`storage.blobPaths`](../configuration/options.md#storage), the restore stops and its job ends in `ERROR`. The database stays unloaded until one of these finishes or withdraws it:

- `resume: true` runs it again with the options it was requested with and its attempt count reset, and restarts Harper. Its job continues the restore, and the earlier job, if it had not already failed, ends in `ERROR`.
- Another request with `on_restart: true` replaces the pending restore, with the same or another `backup_id`. This is also how to change an option. The replaced restore's job ends in `ERROR`.
- An ordinary restore (without `on_restart`) can replace a restore that has stopped. While a restart restore is still pending, an ordinary restore's job ends in `ERROR` naming `resume=true`, `cancel=true` and another `backup_id` with `on_restart=true`; offline, the command fails telling you to withdraw it with `cancel=true` first.
- `cancel: true` withdraws it ([cancelling](#cancelling-a-restart-restore)).

`resume` and `cancel` take only `database`. Each refuses `backup_id`, `on_restart`, `retain_previous`, `target_database`, `immutable_source`, `allow_engine_only`, `accept_incompatible_backup` and `accept_unverified_blobs` with status code 400. They are checked when submitted, before a job is created: `resume` fails with status code 404 when there is no restart restore to resume, and `cancel` with 404 when there is no restore to cancel and 409 when the restore has already been applied and is being finished.

#### Cancelling a restart restore

`cancel: true` withdraws the pending or stopped restore. A job still waiting on it ends in `ERROR` with the message `Cancelled`. Unless the restore had begun replacing the database, its backup is no longer protected from deletion:

```json
{ "operation": "restore_backup", "database": "data", "cancel": true }
```

| Result field    | Description                                                                                                                                                                                                                                                                                                                                                                                                                      |
| --------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `database`      | The database.                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `cancelled`     | The id of the withdrawn restore, or `unreadable restore record`.                                                                                                                                                                                                                                                                                                                                                                 |
| `still_blocked` | `true` when the restore had already begun replacing the database. The database stays unloaded until a restore of it succeeds.                                                                                                                                                                                                                                                                                                    |
| `restarting`    | `true` when Harper restarts to load the database and the components that use it, because this boot started without it or in restore safe mode. `false` when the restore was requested after this boot started, since the database is still loaded, and when `still_blocked` is `true`. Also `false` while another restore would start Harper without components: `message` names it, and the database loads at the next restart. |
| `message`       | What happened, in words.                                                                                                                                                                                                                                                                                                                                                                                                         |

If the restore's record was removed but the disk could not confirm the removal durable, `message`, here and from the CLI below, ends by saying so: a power loss soon after can bring the restore back, and if it does, cancel it again with `restore_backup cancel=true`.

When `still_blocked` is `true`, recover with an ordinary restore or an `on_restart` restore of the database, or with `resume: true`. If the restore's record could not be read, `resume` fails with status code 404, but the other two still recover it.

Starting Harper would run a pending restore, so to withdraw one while Harper is stopped, run the same command from the CLI:

```bash
harper restore_backup database=data cancel=true
```

This changes only the files: it restarts nothing, always reports `restarting: false`, and the restore's job is marked failed when Harper next starts. With Harper stopped, the CLI refuses `on_restart=true`, `resume=true` and `retain_previous=true`, which need the server running; passing them as `false` is the same as omitting them.

#### An unreadable restore record

If a restore's record on disk cannot be read, its database stays unloaded, and a restore of that database fails, telling you to remove the record with `restore_backup cancel=true`. Offline, the error names the file instead.

#### Restore safe mode

A component that opens the database itself would see a database that is only partly replaced, or write to one that is about to be replaced after its pre-restore backup was taken. So Harper starts without loading any component, in restore safe mode, while any of these is true of a restart restore, or of a restore that replaced one:

- it has stopped after its last attempt,
- it has begun replacing its database and has not published, or
- it has taken, or begun taking, its pre-restore backup and has not published.

The same applies while any restore record cannot be read. For that boot Harper sets [`HARPER_SAFE_MODE`](../configuration/overview.md#harper_safe_mode) to `restore-unpublished` and logs at error level in `hdb.log` (with the record's path in place of the database name when it cannot be read):

```
A restore (<database>) has not published, so this boot starts in safe mode and loads no component. Finish it with restore_backup for that database: resume=true or another backup_id with on_restart=true, or, once it has stopped retrying, an ordinary restore; Harper restarts by itself once no restore keeps components off. cancel=true withdraws a restore that had not begun replacing the database.
```

The operations API keeps running, so finish or withdraw the restore as [above](#failed-attempts). Once no restore keeps components off, Harper restarts by itself and loads them. An ordinary restore that does so reports `restarting: true` in its result. If you start Harper with `HARPER_SAFE_MODE` already set, Harper keeps your value, across its own restarts too, and does not log this message.

An incomplete restore that is not a restart restore, including one an earlier version of Harper left, blocks only its own database ([if a restore is interrupted](#if-a-restore-is-interrupted)).

### Restoring a `get_backup` archive

<VersionBadge version="v5.5.0" />

`restore_backup` restores a [`get_backup`](#get_backup) archive, so a database can be restored from a snapshot kept off-host, or cloned from another node, without a shell on the server:

```bash
harper get_backup database=data target=https://node-1.example.com:9925 out=./data.tar.gz
harper restore_backup database=data file=./data.tar.gz
# at the next startup, for a database a component keeps open
harper restore_backup database=data file=./data.tar.gz on_restart=true
# against a remote server
harper restore_backup database=data file=./data.tar.gz target=https://node-2.example.com:9925
```

The CLI sends the file as the `payload` of a `restore_backup_archive` request, the last part of a `multipart/form-data` request whose other parts are the fields above. Harper extracts the archive as it arrives, so the request returns once the upload is extracted, with the `job_id` and the archive's `archive_sha256`. The restore then runs as a job, like any other.

`database` is the database the archive replaces. It may be a database that does not exist yet; the archive's own database name is reported but not used. `backup_id`, `target_database` and `immutable_source` do not apply to an archive and are refused with status code 400. `on_restart`, `retain_previous`, `accept_incompatible_backup` and `accept_unverified_blobs` apply as they do to a managed backup, and `allow_engine_only` admits an archive made with `exclude_blobs` ([below](#an-archive-made-with-exclude_blobs)). The `system` database is restored from an archive only with Harper stopped.

#### From a URL, S3 or Azure

<VersionBadge version="v5.5.0" />

Instead of uploading the archive, a `restore_backup_archive` request can name where it is kept, in a `source` object, and the restore job fetches it from there. Everything after the fetch is the same as for an upload.

```json
{ "operation": "restore_backup_archive", "database": "data",
  "source": { "type": "url", "url": "https://store.example.com/backups/data.tar.gz?X-Amz-Signature=..." } }

{ "operation": "restore_backup_archive", "database": "data",
  "source": { "type": "s3", "bucket": "backups", "key": "nightly/data.tar.gz", "region": "us-east-1",
    "credentials": { "access_key_id": "...", "secret_access_key": "...", "session_token": "..." } } }

{ "operation": "restore_backup_archive", "database": "data",
  "source": { "type": "azure", "account": "acct", "container": "backups", "blob": "nightly/data.tar.gz",
    "credentials": { "account_key": "..." } } }
```

| `type`  | Fields                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| ------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `url`   | `url`: an `https:` URL with no user name or password. A presigned S3 URL or an Azure SAS URL works here. Up to 5 redirects are followed, each to `https:` only, and no header is carried across one.                                                                                                                                                                                                                                                                                                                      |
| `s3`    | `bucket`, `key` (at most 1024 bytes), `region`, and `credentials` with `access_key_id`, `secret_access_key` and an optional `session_token`. `endpoint`, optional, is the `https:` origin of an S3-compatible store; the default is the AWS endpoint for `region`, such as `https://s3.<region>.amazonaws.com` (`amazonaws.com.cn` in the China regions). `AWS_ENDPOINT_URL_S3`, `AWS_USE_FIPS_ENDPOINT`, `AWS_USE_DUALSTACK_ENDPOINT` and AWS profile settings never change it. Needs the [AWS SDK](#needs-the-aws-sdk). |
| `azure` | `account`, `container`, `blob`, and exactly one of `credentials` with `account_key` (Shared Key), or `sas`, the query string of a SAS. `endpoint_suffix`, optional, replaces `core.windows.net`.                                                                                                                                                                                                                                                                                                                          |

Only a super user can send one. A request with both `payload` and `source` is refused with status code 400, and `restore_backup` refuses `source` with status code 400 naming `restore_backup_archive`, since an older server would ignore it and restore its latest managed backup. A worker thread's [`server.operation()`](../http/api.md#serveroperationoperation-context-authorize) call is run on the main thread.

The request is checked as an upload is, before the job is queued, and the response carries the `job_id` and `pulling_from`, what the source is recorded as. The job's `result` reports the same in `restored_from`, and `archive_sha256`.

From the CLI, `source=` takes a URI, and credentials come from environment variables, so they stay out of the shell history and the process list. A signed URL is the one credential passed as `source=` itself.

```bash
harper restore_backup database=data source='https://store.example.com/backups/data.tar.gz?X-Amz-Signature=...'
# HARPER_SOURCE_ACCESS_KEY_ID, HARPER_SOURCE_SECRET_ACCESS_KEY and, optionally, HARPER_SOURCE_SESSION_TOKEN
harper restore_backup database=data source=s3://backups/nightly/data.tar.gz region=us-east-1
# endpoint= for an S3-compatible store
harper restore_backup database=data source=s3://backups/data.tar.gz region=auto endpoint=https://acct.r2.cloudflarestorage.com
# HARPER_SOURCE_ACCOUNT_KEY, or HARPER_SOURCE_SAS
harper restore_backup database=data source=azure://acct/backups/nightly/data.tar.gz
# endpoint_suffix= for an Azure cloud other than core.windows.net
harper restore_backup database=data source=azure://acct/backups/data.tar.gz endpoint_suffix=core.chinacloudapi.cn
```

An `s3://` source without both `HARPER_SOURCE_ACCESS_KEY_ID` and `HARPER_SOURCE_SECRET_ACCESS_KEY`, or an `azure://` source without `HARPER_SOURCE_ACCOUNT_KEY` or `HARPER_SOURCE_SAS`, is refused before anything is sent.

An Azure blob URL, `https://<account>.blob.<endpoint suffix>/<container>/<blob>`, names its own endpoint suffix. On `core.windows.net`, `core.chinacloudapi.cn` or `core.usgovcloudapi.net` it is read as an `azure` source when `HARPER_SOURCE_ACCOUNT_KEY` or `HARPER_SOURCE_SAS` is set; otherwise, and on any other suffix, it is read as a `url` source and no credential from the environment is sent. For another Azure cloud, use `azure://` with `endpoint_suffix=`. In either form, the container and blob are percent-decoded, so `%24root` names `$root`. `source=` is refused with `file`, `cancel` or `resume`, and with Harper stopped: download the archive and restore it with `file=` instead.

##### What is kept, and what is not

The source's credentials (a URL's path and query, a key, a session token, a SAS) are never written to the job record, the extracted archive's record, the restore's receipt, the job's result or message, the log, or the CLI's output. Harper records a source only as its description: a URL's origin and a short hash of the whole URL (`https://store.example.com (url 1a2b3c4d)`), `s3://<bucket>/<key>`, or `azure://<account>/<container>/<blob>`. A source with an `endpoint`, or an `endpoint_suffix` other than `core.windows.net`, adds it: `s3://<bucket>/<key> at <endpoint>`, `azure://<account>/<container>/<blob> at <endpoint suffix>`. A failed fetch reports that description and an HTTP status or a fixed code, never the store's own message, which can repeat a signed URL. What the archive contains, its manifest and entry names, is reported as an uploaded archive's is, so a store that writes a credential into the archive it serves can have it reported.

So the credentials reach the job's first thread only, and a job whose thread is lost cannot be run again: it ends in `ERROR`, and the restore must be sent again. The fetch is made once, with no retry, for the same reason.

##### The network

Harper fetches over `https:` only, verifies the server's certificate, and presents no client certificate. It connects only to an address it has checked: never loopback, link-local (including cloud metadata addresses), multicast, or another special-purpose address, whichever the name resolves to, and never a private one (`10.0.0.0/8`, `172.16.0.0/12`, `192.168.0.0/16`, `100.64.0.0/10`, `fc00::/7`, `fec0::/10`) unless allowed. A name with any answer that is refused is refused.

```yaml
storage:
  restorePull:
    allowPrivateNetworks: false # true to fetch from a store on a private network
    timeout: 6h # the whole fetch, from 1s to 7d
    idleTimeout: 60s # with no bytes arriving, from 1s to 1h
```

The fetch fails at `timeout`, or when no bytes arrive for `idleTimeout`. A restore that is not reading, because it is waiting on the disk, does not count as idle. A change takes effect after a restart.

##### Errors

A fetch that fails ends the job in `ERROR`, with the database as it was. Its message names the source's description and either the store's HTTP status or a fixed code, such as `Fetching the archive from s3://backups/nightly/data.tar.gz failed: HTTP 403`. A 4xx answer (a bad credential, a missing archive), an address the policy refuses (`ADDRESS_DENIED`), a certificate that does not verify, or a redirect to `http:` is a request to correct; a 5xx answer, a 429, a connection that fails, `IDLE_TIMEOUT` or `DEADLINE` is a store or network to try again. The archive itself is checked as an upload's is, including [space](#space-and-one-upload-at-a-time): a `Content-Length` larger than the space left is refused before anything is read, and while another archive is being extracted, the job ends with the same refusal an upload gets.

##### Needs the AWS SDK

An `s3` source uses the optional `@aws-sdk/client-s3` package, as [`import_from_s3`](../operations-api/operations.md#import_from_s3) does. Without it, the request is refused with status code 501 naming the missing package and how to install it.

#### Which archives are accepted

- **Made by `get_backup` of a RocksDB database.** The archive's first entry, `harper-backup.json`, says what a reader needs to restore it, and an archive needing something this version lacks is refused before anything is written. An archive with no such entry, made before v5.3.2, is restored only with `accept_incompatible_backup: true`. An LMDB database's `get_backup` is a database file, not this archive, and an LMDB database cannot be restored this way.
- **With its blobs, or with `allow_engine_only`.** Every blob root of the database is replaced with what the archive carries. An archive made with `exclude_blobs` carries none, and is refused before anything is written unless the request sets `allow_engine_only: true` ([below](#an-archive-made-with-exclude_blobs)).
- **No more blob roots than this instance has.** Blob references record which root they are in, so the archive's blob roots must each have a configured [`storage.blobPaths`](../configuration/options.md#storage) entry at the same position. An archive made with `exclude_blobs` on v5.5.0 or later carries no blob root but records how many its database had, and is held to the same count; one made earlier records none, and a record it restores under a blob path this instance lacks fails the proof with the database as it was.
- **Only regular files and directories**, with relative names that stay inside the database. A link, an absolute path, a `..` segment, or two names that differ only by case or Unicode normalization are refused.
- **Whole.** A gzipped archive is checked against its own checksum as it is extracted, so one cut short or damaged is refused. A plain `tar` (`gzip: false`) has no checksum over its contents. It must end with the tar end-of-archive marker and be at least as long as its entries' headers and contents, so one cut short is refused, including one cut exactly between two entries. One whose entries carry extended (pax or long-name) headers, cut between two entries, can still pass, and damaged bytes inside a plain `tar` are found only if the proof below reads them. Restore the default gzipped archive, or pin it with `sha256`.

#### What it checks, and when the database is replaced

The archive is extracted beside each place it goes: the database files into a reserved directory next to the database directory, and each blob root's files into one next to that blob root. Each must be on the same filesystem as its destination, because the restore installs it by renaming, without copying it again. The request is refused with status code 400, naming both paths, when the database directory or a blob root is itself a mount point on another filesystem. It is refused the same way when a blob root is the database directory, or one of them is inside another, since renaming one would move the other: each must be a directory of its own.

Before anything is replaced, while the database keeps serving, the job proves the extracted archive the way [every restore](#what-a-restore-checks) proves what it publishes, and then reads every store of the database to its end, so a damaged table file anywhere in the archive is found. A record whose blob reference points outside the database's blob paths fails the proof, whatever `accept_unverified_blobs` says. An archive that fails is removed, and the job ends in `ERROR` with the database as it was. Then the restore closes the database, renames the extracted files into place, checks that what opens there is the database it proved, and publishes it. With `on_restart: true`, the proven archive waits for the next startup instead, and a `pre_restore_backup_id` is taken as for a managed backup. The extracted files, and the database files they replaced, are removed once the restore has published.

The job's `result` reports `restored_from` (`upload`, or the path of an offline restore's file) and `archive_sha256` in place of `backup_id`.

#### An archive made with `exclude_blobs`

An archive made with `get_backup` `exclude_blobs: true` holds the database's records but none of its blob files, which may be all that is left of a database after a loss. `allow_engine_only: true` restores it: the database files are replaced, and the blob roots are kept as they are, so each restored record reads the blob file that is there now.

```bash
harper restore_backup database=data file=./data-noblobs.tar.gz allow_engine_only=true
# on a node whose blob files were lost too: restore the records, with their blobs missing
harper restore_backup database=data file=./data-noblobs.tar.gz allow_engine_only=true accept_unverified_blobs=true
```

- **Before the database is closed**, the job proves the archive as above, checking each blob reference against the blob files already on this instance. A reference whose file is missing fails the job with the database as it was, unless `accept_unverified_blobs: true`.
- **With the database closed**, every reference is checked again before anything is replaced, reading the header of each referenced blob file and inflating a compressed one in full. The database stays closed for this as well as for the swap, so the outage is longer than for an archive that carries its blobs, and grows with the number of blobs its records reference and the size of the compressed ones. An archive whose records reference no blob files skips this check. A blob file removed between the two checks fails the job with the database as it was, and it reopens.
- **A restore interrupted after it replaced the database** checks the references when it is resumed. If a blob file went missing meanwhile, the resume fails and the database stays blocked: put the file back and run `resume: true` again, or withdraw the restore with `cancel: true` and send the archive again with `accept_unverified_blobs: true`.
- **A restored record can read a blob that is no longer its own** if the blob file it referenced was replaced since the archive was made, as with a managed backup made with `exclude_blobs`.
- **A blob written after the restore gets a new file**, never one a restored record or its retained history references, even where those files are missing.

An archive made before v5.3.2 has no `harper-backup.json` to say it was made with `exclude_blobs`. With `accept_incompatible_backup: true`, `allow_engine_only: true` restores it the same way, keeping the blob roots, and refuses it if it carries a blob file. Without `allow_engine_only`, such an archive replaces every blob root with the none it carries: a record whose blob file is then missing fails the job, and `accept_unverified_blobs: true` there would remove the blob files this instance has.

The `result` reports `allow_engine_only: true`, and `blob_integrity: unverified` when `accept_unverified_blobs` let missing blobs through.

#### Space, and one upload at a time

An instance extracts one archive at a time. Another, uploaded or pulled from a source, is refused with status code 409, before any of it is read, until the first is extracted. The extracted archive takes about the space of the database it holds, plus its blobs, until the restore publishes; the database it replaces is removed only then. Each filesystem the archive is extracted to may take the space left on it, less a reserve of 5% of the filesystem (at least 1 GiB). Extraction stops with status code 507 when it would go past that on any of them, or when a filesystem fills. When the request has a `Content-Length`, as the CLI's does, an upload larger than all of them together is refused with 507 before any of it is read. On Node.js the whole upload must arrive within the operations API's request timeout, [`operationsApi.network.timeout`](../configuration/options.md#operationsapi), which is 5 minutes when it is not set; raise it to send an archive that takes longer.

Where a storage quota limits the instance, as on Fabric clusters that Harper hosts, what the archive writes under Harper's root directory also takes from the quota, whichever filesystems it is on: together, those writes may take what the quota's last usage report leaves, less what archive restores have taken since that report and less the reserve. Harper keeps a record of that space until a report counts it. While such a record cannot be read, an upload is refused with status code 503 before any of it is read, since admitting it could go past the quota. The message names what could not be read; send the upload again shortly. With Harper stopped, the restore ends with the same message.

#### Older servers

An archive is uploaded with its own operation, `restore_backup_archive`, which a server without archive restore refuses and restores nothing: v5.1 to v5.4 answer that the operation was not found (status code 400), and earlier releases refuse the multipart upload (status code 415). Sent as `restore_backup`, an older server would ignore the archive and restore its latest managed backup, so `restore_backup` refuses a `payload` with status code 400. It refuses a `file` field the same way, which a CLI before v5.5 sends for `harper restore_backup file=./data.tar.gz`. This holds behind a load balancer whose nodes run different versions, where one request can reach a new node and the next an old one.

The CLI reports either refusal as a server that predates archive restore. `harper restore_backup ./data.tar.gz`, with no `file=`, is refused rather than read as a restore of the latest managed backup.

#### With Harper stopped

`harper restore_backup database=data file=./data.tar.gz` with Harper stopped extracts, proves and publishes the archive in the same way, and reports `restored_to` as an offline restore does. It takes the same options except `on_restart` and `retain_previous`.

#### If an archive restore is interrupted

A restore that fails, or whose process dies, after it began replacing the database keeps the extracted archive with its record, and the database stays blocked. Finish it from what was extracted, with no upload, using `resume: true`, with Harper running or stopped:

```bash
harper restore_backup database=data resume=true
```

A `resume` that fails leaves the restore as it was, to be resumed again or withdrawn. If Harper's process died after the restore began replacing the database, its job ends in `ERROR` at the next startup with a message that names `resume=true` and `cancel=true`.

A restore that stopped before it began replacing the database is withdrawn when Harper next starts: the database loads as it was, what was extracted is removed, and the archive has to be sent again.

A restore requested with `on_restart: true` is instead retried at the next startup, as any [restart restore](#failed-attempts) is; `resume: true` for it needs Harper running, and with Harper stopped, starting Harper retries it.

Until it is finished or withdrawn, another restore of that database is refused with status code 409 naming `resume=true` and `cancel=true`. `cancel: true` withdraws an archive restore that had not begun replacing the database, and removes what it extracted. Once it has begun, `cancel` leaves the database blocked, as for any restore, until a restore of it succeeds.

## `get_backup`

<EngineBadge engines="RocksDB, LMDB" />

Streams a full snapshot of the specified database in the HTTP response for download — there is no server-side artifact and nothing to clean up. The server must be running; this is the one backup operation with no offline form. Behavior depends on the storage engine:

- **RocksDB** <VersionBadge type="changed" version="v5.2.0" /> — streams a `tar` archive of the current database state — all tables, the transaction log, and any file-backed blobs — gzipped by default (`gzip` is a RocksDB-only option and compresses the snapshot substantially). Pass `"gzip": false` for a plain `tar`, or `"exclude_blobs": true` to leave blobs out. The snapshot is always the current state; downloading a specific historical `backup_id` is not supported — to move a retained managed backup off-host, copy its whole per-database backup repository (see [Limitations](./overview.md#limitations)). Restoring a RocksDB snapshot by hand takes an extra step when the database has blobs — see [download a snapshot and restore it manually](./overview.md#example-download-a-snapshot-and-restore-it-manually).
- **LMDB** — streams the `.mdb` file, without external blob files. Specify `"table"` for a single table or `"tables"` for a set; a table-filtered download includes the audit store only with `"include_audit": true`. These options are LMDB-only. For databases with file-backed blobs, use a coordinated filesystem or volume backup of the database and all blob roots with Harper stopped; see [LMDB recovery](./overview.md#lmdb-).

```json
{ "operation": "get_backup", "database": "data" }
```

From the CLI, pass `out=<path>` to choose the output file (defaults to a name derived from the response):

```bash
harper get_backup database=data out=./data.tar.gz
harper get_backup database=data target=https://node-2.example.com:9925 out=./data.tar.gz
```

## `export_backup_archive`

<VersionBadge version="v5.5.0" />

<EngineBadge engines="RocksDB" />

Sends the archive [`get_backup`](#get_backup) would stream to an object in Amazon S3 (or an S3-compatible store) or Azure Blob Storage, as a background [job](../operations-api/operations.md#jobs). Harper streams the snapshot straight to the store in parts: nothing is written to the node's disk, and the archive never passes through the caller. The object is the same archive `get_backup` produces, so [`restore_backup_archive`](#from-a-url-s3-or-azure) restores it from the same place.

```json
{ "operation": "export_backup_archive", "database": "data",
  "destination": { "type": "s3", "bucket": "backups", "key": "nightly/data.tar.gz", "region": "us-east-1",
    "credentials": { "access_key_id": "...", "secret_access_key": "...", "session_token": "..." } } }

{ "operation": "export_backup_archive", "database": "data",
  "destination": { "type": "azure", "account": "acct", "container": "backups", "blob": "nightly/data.tar.gz",
    "sas": "sv=...&sp=cw&sig=..." } }
```

`database` defaults to `data`. `gzip` (default `true`) and `exclude_blobs` (default `false`) mean what they mean for `get_backup`; an archive made with `exclude_blobs` restores only with [`allow_engine_only`](#an-archive-made-with-exclude_blobs). The archive is always the whole database: `table` and `tables` are refused, and so is the `system` database.

The `destination` names the object. The caller chooses its key; Harper adds nothing to it.

| `type`  | Fields                                                                                                                                                                                                                                                                                                                                                                                                          |
| ------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `s3`    | `bucket`, `key`, `region`, `credentials` and the optional `endpoint`, as for an [`s3` source](#from-a-url-s3-or-azure). `server_side_encryption`, optional, is `AES256` or `aws:kms`, and `kms_key_id` names the key for `aws:kms`; without them the bucket's default encryption applies. `overwrite`, optional, is described [below](#an-object-that-already-exists). Needs the [AWS SDK](#needs-the-aws-sdk). |
| `azure` | `account`, `container`, `blob`, one of `credentials` with `account_key` or `sas`, and the optional `endpoint_suffix`, as for an [`azure` source](#from-a-url-s3-or-azure). `overwrite`, optional. The container must exist.                                                                                                                                                                                     |

A `url` destination, such as a presigned upload URL, is not supported: one signed request cannot carry an archive whose length is not known when it starts.

Only a super user can send one, and a worker thread's [`server.operation()`](../http/api.md#serveroperationoperation-context-authorize) call is run on the main thread. The request is checked before the job is queued, and the response carries the `job_id` and `exporting_to`, the destination's description. When the job completes, its `result` holds what a restore needs:

```json
{
	"database": "data",
	"destination": "s3://backups/nightly/data.tar.gz",
	"bytes": 52428800,
	"sha256": "9f2c...",
	"gzip": true,
	"blobs": true
}
```

`sha256` is the SHA-256 of the bytes Harper sent. Pass it as `sha256` to `restore_backup_archive` to have the restore refuse anything else.

From the CLI, `destination=` takes a URI and the credentials come from environment variables, so they stay out of the shell history and the process list:

```bash
# HARPER_DESTINATION_ACCESS_KEY_ID, HARPER_DESTINATION_SECRET_ACCESS_KEY and, optionally, HARPER_DESTINATION_SESSION_TOKEN
harper export_backup_archive database=data destination=s3://backups/nightly/data.tar.gz region=us-east-1
# endpoint= for an S3-compatible store; overwrite=true to replace an object
harper export_backup_archive database=data destination=s3://backups/data.tar.gz region=auto endpoint=https://acct.r2.cloudflarestorage.com overwrite=true
# server-side encryption with a KMS key
harper export_backup_archive database=data destination=s3://backups/data.tar.gz region=us-east-1 server_side_encryption=aws:kms kms_key_id=alias/backups
# HARPER_DESTINATION_ACCOUNT_KEY, or HARPER_DESTINATION_SAS
harper export_backup_archive database=data destination=azure://acct/backups/nightly/data.tar.gz
# against a remote server
harper export_backup_archive database=data destination=s3://backups/data.tar.gz region=us-east-1 target=https://node-2.example.com:9925
```

The command prints the `job_id`; follow the job with `harper get_job id=<job_id>`. An argument the destination's type does not take, such as `server_side_encryption=` with `azure://`, is refused, and so is a `?` or `#` in `destination=`: an object whose name holds one is exported through the operations API. The server must be running: there is no offline form. The `HARPER_SOURCE_*` variables a pull reads are never used for an export.

### Progress

While the job runs, `get_job` shows how far the upload has got, updated every few seconds:

```json
{ "status": "IN_PROGRESS", "progress": { "bytes_written": 33554432, "parts": 2 } }
```

`bytes_written` counts bytes the store has confirmed. The archive's final size is not known until the snapshot ends, so there is no percentage.

### Nothing partial is ever readable

The archive is written as an S3 multipart upload or as staged blocks of an Azure block blob. Either way the object does not exist at its key until the last step, which Harper takes only after every byte of the snapshot has been confirmed by the store. A job that fails, a node that stops mid-upload, or a credential that expires leaves no object that could be mistaken for a backup.

What a failed upload can leave is the parts already sent, which are not readable as an object but are stored until removed:

- **S3**: Harper aborts the multipart upload when the job fails. If the node itself stops, or the abort is refused, the parts stay, and S3 bills for them. Add a lifecycle rule with `AbortIncompleteMultipartUpload` to the bucket to remove them after a number of days.
- **Azure**: uncommitted blocks are discarded by the service a week after the last one was staged. There is nothing to abort.

If the final step's answer is lost, or the store answers it with an error of its own (a 5xx), the object may exist all the same. The job ends in `ERROR` and its message says so; look for the object before exporting again.

### An object that already exists

By default an export does not replace an object. The store refuses the final step when the key is already taken, the job ends in `ERROR` naming `overwrite`, and the existing object is untouched. The check is made by the store at the end, atomically, rather than by Harper at the start: a credential that can only write cannot look, and a look at the start would not cover an object created during the upload. So the refusal arrives after the archive has been uploaded.

With `"overwrite": true` in the destination, the export replaces whatever is at the key.

On S3 the refusal is a conditional write (`If-None-Match: *` on the completion), which Amazon S3 enforces. An S3-compatible store may not implement conditional writes, and would replace the object. So when the destination has an `endpoint`, Harper also looks for the object itself (a `HEAD` request) before the upload starts and again just before completing it. An object found at the start is refused before anything is uploaded. Those credentials must therefore be able to read the object; when they cannot, the export is refused and names `overwrite`. A store that follows AWS permissions answers 403 rather than 404 for a missing object unless the credential can also list the bucket (`s3:ListBucket`), so grant that too. With `"overwrite": true` Harper does not look. The look narrows the gap but cannot close it: on a store that ignores the conditional write, an object another writer creates between the last look and the completion is replaced.

### The credentials an export needs

Write access to the one key is enough on Amazon S3 and Azure, where Harper never reads from or lists the destination. An S3-compatible store (a destination with an `endpoint`) also needs read access to the object unless `overwrite` is `true`, as described above; Harper asks only for the object's headers, never its content.

- **S3**: `s3:PutObject` on the object, and `s3:AbortMultipartUpload` so a failed upload can be discarded. With `aws:kms`, the key policy must also allow `kms:GenerateDataKey` and `kms:Decrypt`, which S3 needs for a multipart upload.
- **Azure**: a SAS with create and write permission (`sp=cw`) on the blob or its container, or an account key.

The credentials are sent with the request and used for that one job. They are never written to the job record, the job's result or message, the log, or the CLI's output; Harper records the destination only as its description (`s3://<bucket>/<key>`, `azure://<account>/<container>/<blob>`, with `at <endpoint>` when one is set). They reach the job's one thread only, so a job whose thread is lost cannot be run again: it ends in `ERROR`, and the export must be sent again. A failure reports the description and the store's HTTP status or a fixed code, never the store's own message.

### Size, memory and time

The archive is sent one part at a time, and one part is held in memory. Parts are 16 MiB up to part 2,000, 64 MiB up to part 5,000 and 128 MiB up to part 10,000, the most parts S3 accepts. An archive up to 32,000 MiB therefore needs 16 MiB of memory, and the largest archive an export can send is 864,000 MiB (about 843 GiB). A larger one fails when it passes that size, with nothing written; split the data across databases, or use `exclude_blobs` and back the blobs up separately.

A part that fails with a 5xx answer, a 429 or a dropped connection is sent again, up to three attempts. The job as a whole is not retried.

Only one export runs on an instance at a time. A second request is refused with status code 409 until the first job has finished.

The upload uses the same [network rules](#the-network) as a pull: `https:` only, with the store's certificate verified, and only to public addresses unless allowed. Its limits are its own:

```yaml
storage:
  backupExport:
    allowPrivateNetworks: false # true to send to a store on a private network
    timeout: 24h # the whole export, from 1s to 7d
    idleTimeout: 60s # a request to the store making no progress, from 1s to 1h
```

The export fails at `timeout`, counted from when the job starts reading the snapshot, or when a request to the store makes no progress for `idleTimeout`. The one exception is the final request, which completes the archive: it is given up to 15 minutes, since a store can take that long to assemble a large object. Time spent reading the snapshot from disk between parts does not count as idle. A change takes effect after a restart.

### What an export does not do

- It does not schedule itself or expire old archives. Run it from a scheduler, and expire objects with the store's lifecycle rules.
- It does not encrypt the archive itself. Use the store's server-side encryption.
- It runs on the node that receives the request and sends that node's copy of the database.
- Amazon S3, Azure Blob Storage and S3-compatible stores that implement multipart uploads are supported. Google Cloud Storage is reachable only through its S3-compatible endpoint, which has not been tested.
