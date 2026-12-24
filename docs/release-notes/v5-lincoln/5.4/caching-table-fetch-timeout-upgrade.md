---
section: 'Upgrade Notes'
order: 35
---

- **From v5.4.7, caching table source fetches time out after 30 seconds by default** and return `504` (or the stale cached record under `stale-if-error`). Sources whose fetches legitimately take longer than 30 seconds need a larger `timeout` or `{ timeout: 0 }` in [`sourcedFrom`](/reference/v5/resources/resource-api#sourcedfromresource-options). See [Caching Table Fetches Time Out and Share Their Failures](#caching-table-fetches-time-out-and-share-their-failures). On RocksDB, a caching table whose source reads another caching table of the same database by the same id also returns this `504`, where it used to answer after 10 seconds: set `timeout: 0` on the outer table and keep the inner table's `timeout` above 10 seconds, or keep the two tables in separate databases ([#4670](https://github.com/HarperFast/harper/issues/4670)).
- **From v5.4.7, requests waiting on a failed caching table fetch receive its error instead of fetching again.** A source whose errors depend on who asked, such as a `403` from forwarding the requester's credentials, must [set `noCacheStore`](/reference/v5/resources/resource-api#sourcedfromresource-options) before it throws.
