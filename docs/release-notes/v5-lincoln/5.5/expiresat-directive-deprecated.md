---
section: Upgrade Notes
---

### `@expiresAt` Is Deprecated; a Record's Expiry Lives in Its Metadata

The [`@expiresAt`](/reference/v5/database/schema#expiresat) directive is deprecated, and Harper logs a warning for each schema field that declares it. Set a record's expiry with `context.expiresAt` on the write, or give the table an `expiration`. The directive still works: each write copies the field into the record's expiry, and reads, search and cleanup now use only that expiry.

What changes for tables that declare `@expiresAt`:

- Search on a table without a source no longer returns a record past its expiry. SQL `UPDATE` and `DELETE` still match it. Tables without the directive keep returning expired records until they are removed.
- Expired records are removed by the table's cleanup scan, which runs once a day, or every `scanInterval` seconds if the table sets one. The separate per-minute sweep is gone; on RocksDB it never ran, so tables there may now remove a backlog of expired records.
- The field is no longer indexed implicitly. Add `@indexed` to the field to keep filtering or sorting on it through an index; without it, a query that sorts by the field alone returns 404.
- Records written before 5.2 carried their expiry only in the field. On the first start after the upgrade, each node reads every record of each such table once, in the background, and copies the field into the expiry of the records that need it. Until it finishes, those records are judged by their field.
