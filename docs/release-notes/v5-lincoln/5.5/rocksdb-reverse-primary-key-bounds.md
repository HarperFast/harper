---
section: Querying
---

### Descending Primary-Key Range Bounds Are Enforced Accurately on RocksDB

Descending primary-key range scans on RocksDB now apply `lt`, `ge`, `starts_with`, `gelt`, and `gtle` bounds identically to ascending scans and LMDB tables across REST (`sort(-id)`), `Table.search`, the operations API (`search_by_conditions` and `search_by_value` with `reverse: true`), and SQL (`ORDER BY id DESC`). Previously, RocksDB applied `exclusiveStart` to the lower key and `inclusiveEnd` to the upper key on reverse scans, so queries such as `GET /T/?id=lt=c&sort(-id)` included `c`, `id=ge=b&sort(-id)` omitted `b`, `id=sw=b&sort(-id)` returned `c` while omitting `b`, and keyset pagination with `id=lt=<cursor>&sort(-id)` repeated the cursor row.

This also affected `DELETE` by query with descending primary-key bounds (for example, `DELETE /T/?id=lt=c&sort(-id)` previously removed `c` as well). Any application code that calls `primaryStore.getRange` or `primaryStore.getKeys` directly on RocksDB with `reverse: true` and explicit `exclusiveStart` or `inclusiveEnd` flags now receives the same lmdb-js bound semantics as LMDB; reverse reads with no bound flags are unchanged.
