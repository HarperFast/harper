---
section: 'Transactions'
---

### Lock Several Records for One Transaction

On RocksDB, [`Table.withKeysLocked(ids, callback)`](/reference/v5/resources/resource-api#concurrency-and-safe-concurrent-writes) runs `callback` in a new transaction once this node holds the lock of every listed record, so a read-decide-write over several records cannot interleave with another holder's, and the callback's writes commit together. They must be to tables in the locked table's database ([harper#2707](https://github.com/HarperFast/harper/issues/2707)). Ids are locked in one canonical order, so callers naming the same records in any order cannot deadlock. The locks are node-scoped, and they exclude only other `withKeysLocked` and `lock()` callers: a plain write that takes no lock is not held back.
