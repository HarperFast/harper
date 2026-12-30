---
section: Storage
---

### HNSW Options Can Change While the Table Takes Writes

From v5.4.7 on RocksDB, changing a structural HNSW option, such as `distance`, `quantization` or `nativePlane`, on a table that takes writes leaves a correct index, also with a rolling restart. Before, workers that had not restarted yet kept writing to the index with the old options while it was rebuilt. Records could go missing from vector search, and updates and deletes could fail with a 500.

Before it clears an index, Harper now waits until every worker has loaded the change and finished the writes it had started. If a worker does not do so within about 10 minutes, the build fails, the index stays unavailable, and the build is retried the next time the table loads. The same wait applies to every index build that starts from the first record, so a plain index no longer misses a write from a worker that had not loaded the schema change. Rebuilding an `HNSW` index with `nativePlane: false` also uses more CPU than before.

An `HNSW` index that an earlier release built, or changed, while its table was taking writes may already be damaged. An upgrade or a restart does not repair it: [rebuild it](/reference/v5/database/schema#rebuilding-an-index) by removing `@indexed` and adding it back. A build of any index that an earlier release left unfinished starts again from the first record after the upgrade. Completed indexes are not rebuilt. If you roll back to an earlier release, that release rebuilds each plain index that this one built on an attribute computed by a resolver function, and queries on the attribute answer 503 until it is done.
