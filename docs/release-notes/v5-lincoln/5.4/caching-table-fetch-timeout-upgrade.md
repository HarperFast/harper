---
section: 'Upgrade Notes'
order: 35
---

- **From v5.4.7, caching table source fetches time out after 30 seconds by default** and return `504` (or the stale cached record under `stale-if-error`). Sources whose fetches legitimately take longer than 30 seconds need a larger `timeout` or `{ timeout: 0 }` in [`sourcedFrom`](/reference/v5/resources/resource-api#sourcedfromresource-options). See [Caching Table Fetches Time Out and Share Their Failures](#caching-table-fetches-time-out-and-share-their-failures).
