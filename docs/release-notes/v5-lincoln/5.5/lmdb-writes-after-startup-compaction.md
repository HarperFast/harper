---
section: Storage
---

### Operations API Writes Persist After LMDB Startup Compaction

After `storage.compactOnStart` replaces an LMDB database, the Operations API now reads and writes the compacted file. The `restart` operation returns before compaction, which runs in the next process before it starts serving requests. Harper records each database's compaction outcome—skips, before/after record counts, swap, and whether the backup was kept or removed—in `hdb.log` as well as console output, reports compaction failures in the startup log, and retains a backup if the record counts differ or cannot be verified. [Compaction](/reference/v5/database/compaction)
