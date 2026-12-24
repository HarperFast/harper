---
section: 'Upgrade Notes'
---

### Caching Table Source Fetches Time Out After 30 Seconds by Default

Starting in v5.4.7 (and included in v5.5.0), a fetch from a caching table's source times out after 30 seconds by default and returns `504` (or the stale cached record under `stale-if-error`). Sources whose fetches legitimately take longer than 30 seconds need a larger `timeout` or `{ timeout: 0 }` in [`sourcedFrom`](/reference/v5/resources/resource-api#sourcedfromresource-options).

On RocksDB, a caching table whose source reads another caching table of the same database by the same id also returns this `504`, where it used to answer after 10 seconds. Set `timeout: 0` on the outer table and keep the inner table's `timeout` above 10 seconds, or keep the two tables in separate databases ([#4670](https://github.com/HarperFast/harper/issues/4670)).

Requests waiting on a failed fetch receive its error instead of fetching again. A source whose errors depend on who asked, such as a `403` from forwarding the requester's credentials, must [set `noCacheStore`](/reference/v5/resources/resource-api#sourcedfromresource-options) before it throws.
