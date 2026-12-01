---
section: Caching
---

### Full-Text and Native Vector Indexes Follow Revalidated Cache Records

On a RocksDB caching table with a `@fullText` index or a `nativePlane` vector index, an expired record that was fetched again from a source that does not set `context.lastModified` was stored without updating those indexes. A full-text search then stopped finding the record, even when the source returned the same value, and a vector index kept the record's old vector. A record the source no longer had kept its index entries. The indexes are now updated whenever such a record is revalidated or removed, and stay correct across a restart. Nothing is added to the table's audit history, and nothing more is replicated. An index that missed updates before this fix is corrected for each record the next time that record is revalidated or evicted. [Caching with `sourcedFrom`](/reference/v5/resources/resource-api#sourcedfromresource-options)
