---
section: 'Upgrade Notes'
---

### Caching Table Source Fetches Time Out After 30 Seconds by Default

Starting in v5.4.7 (and included in v5.5.0), a fetch from a caching table's source times out after 30 seconds by default and returns `504` (or the stale cached record under `stale-if-error`). Sources whose fetches legitimately take longer than 30 seconds need a larger `timeout` or `{ timeout: 0 }` in [`sourcedFrom`](/reference/v5/resources/resource-api#sourcedfromresource-options).
