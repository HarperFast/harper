---
section: Storage
---

### Index Builds Are Correct While the Table Takes Writes

From v5.4.4, a build of a plain `@indexed` index indexes every record as it was last written, including records written while the build runs. This covers adding `@indexed` to a table that has records, rebuilding an index, and a build that resumes after a restart. It does not cover an index with a `type`, such as `HNSW`, or a write handled by a worker that has not loaded the schema change yet, most likely an operation that was already running when the index was added, such as an import job.

Before, a record written during a build could keep an index entry for a value it no longer had, so a query for the old value returned it. On LMDB it could also lose the entry for its new value. An index built before v5.4.4 while its table was taking writes may hold such entries: [rebuild it](/reference/v5/database/schema#rebuilding-an-index) by removing `@indexed` and adding it back. The same steps repair `null` index entries that a release before v5.4.0 left missing or stale.

A build that a release before v5.4.4 left unfinished starts again from the first record after the upgrade. Completed indexes are not rebuilt. On LMDB, a build takes about twice as long as before. See [Adding an Index to a Table That Has Records](/reference/v5/database/schema#adding-an-index-to-a-table-that-has-records).
