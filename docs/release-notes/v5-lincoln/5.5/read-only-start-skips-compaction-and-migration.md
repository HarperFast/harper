---
section: Storage
---

### Read-Only Startup Skips Compaction and Migration

Starting Harper in read-only mode (`HARPER_READONLY`, `--readonly`, or `storage.readOnly`) no longer runs `storage.compactOnStart` or `storage.migrateOnStart`. Before, a read-only start with one of them set replaced LMDB database files or converted them to RocksDB, and after a conversion it could not start until Harper was started writable. Harper now logs one line for each job it skips and leaves the setting in place, so the next writable start runs the job. See [compact on start](/reference/v5/database/compaction#compact-on-start).

`HARPER_READONLY` now ignores case and surrounding spaces: `FALSE` and `False` mean the same as `false`. Any other value except `0` or an empty one, `off` and `no` included, still turns it on. Before, `FALSE` and `False` turned read-only mode on, so an instance started with one of them now accepts writes unless `--readonly` or `storage.readOnly` is also set.
