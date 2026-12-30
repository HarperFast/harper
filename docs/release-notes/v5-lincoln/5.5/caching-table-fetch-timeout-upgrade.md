---
section: 'Upgrade Notes'
---

### Caching Table Source Fetches Time Out After 30 Seconds by Default

From v5.5.0, a fetch from a caching table's source times out after 30 seconds unless you set another `timeout` in [`sourcedFrom`](/reference/v5/resources/resource-api#sourcedfromresource-options), and returns `504` (or the stale cached record under `stale-if-error`). In v5.4 the timeout applied only where it was set. Sources whose fetches legitimately take longer than 30 seconds need a larger `timeout` or `{ timeout: 0 }`.

On RocksDB, a caching table whose source reads another caching table of the same database by the same id also returns this `504`, where it used to answer after 10 seconds. Set `timeout: 0` on the outer table, and on the inner table keep the default or set `0` or more than 10 seconds. Or keep the two tables in separate databases ([#4670](https://github.com/HarperFast/harper/issues/4670)).

Since v5.4.7, requests waiting on a failed fetch in the same worker thread receive its error instead of fetching again, except a 401 or 403: each waiting request calls the source with its own credentials, in turn, or gets a `504` once it has waited for `timeout`. The [`sourcedFrom` reference](/reference/v5/resources/resource-api#sourcedfromresource-options) lists the other failures that are not shared.
