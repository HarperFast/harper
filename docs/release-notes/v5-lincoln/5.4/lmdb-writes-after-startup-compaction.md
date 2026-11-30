---
section: Storage
---

### Operations API Writes Persist After LMDB Startup Compaction

After `storage.compactOnStart` replaces an LMDB database, the Operations API now reads and writes the compacted file. When Harper restarts, compaction runs after the previous process and its workers exit. Harper retains a backup if the record counts differ or cannot be verified. [Compaction](/reference/v5/database/compaction)
