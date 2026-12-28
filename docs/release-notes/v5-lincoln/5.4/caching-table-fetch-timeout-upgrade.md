---
section: 'Upgrade Notes'
order: 35
---

- **From v5.4.7, requests waiting on a failed caching table fetch in the same worker thread receive its error instead of fetching again.** A 401 or 403 is not shared: each waiting request still calls the source with its own credentials, unless it has already waited for the `timeout` you set. See [Caching Table Fetches Can Time Out and Share Their Failures](#caching-table-fetches-can-time-out-and-share-their-failures) for the other failures that are not shared.
- **From v5.4.7, a caching table source can have a fetch `timeout`, which is off unless you set it** in [`sourcedFrom`](/reference/v5/resources/resource-api#sourcedfromresource-options). Before setting one on RocksDB, check for a caching table whose source reads another caching table of the same database by the same id. The inner read waits until the outer fetch stops holding the record, 10 seconds without a `timeout`, so leave the outer table's `timeout` unset or `0` and keep the inner table's unset, `0` or above 10 seconds, or keep the two tables in separate databases ([#4670](https://github.com/HarperFast/harper/issues/4670)). From v5.5.0, the default is 30 seconds.
