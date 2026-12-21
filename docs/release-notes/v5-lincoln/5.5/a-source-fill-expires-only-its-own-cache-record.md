---
section: Bug Fixes
---

A write that a caching table's source `get()` makes to another table keeps that table's own expiry. Before, the write took the cache record's expiry, from the cache table's `expiration` or from the `context.expiresAt` the source set. A row in a permanent table, and its blobs, were evicted when the cache record expired, and a table with a longer `expiration` was cut to the cache's. Only the cached record now takes the cache expiry, as [documented](/reference/v5/resources/resource-api#source-get--controlling-timestamp-and-expiration). The fix applies to new writes: rows already stamped with the cache expiry keep it until they are rewritten, so rewrite any you need promptly, before the next cleanup scan removes them, and again after the last node that serves source fills is upgraded, since a node not yet upgraded keeps stamping the cache expiry and replicates it.
