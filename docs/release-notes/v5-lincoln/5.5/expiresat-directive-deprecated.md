---
section: Upgrade Notes
---

### `@expiresAt` Is Deprecated; a Record's Expiry Lives in Its Metadata

The [`@expiresAt`](/reference/v5/database/schema#expiresat) directive is deprecated, and Harper logs a warning for each schema field that declares it. Set a record's expiry with `context.expiresAt` on the write, or give the table an `expiration`. The directive still works: each write copies the field into the record's expiry, which is what reads and cleanup use.

What changes for tables that declare `@expiresAt`:

- `@expiresAt` does not hide expired records from search results. A `get` or subscription hides a record once its expiry passes, but search keeps returning it until the cleanup scan removes it. With the per-minute sweep gone (next point), that can now take longer, so filter on the expiry field in the query if search must leave expired records out.
- Expired records are removed by the table's cleanup scan, which runs every `scanInterval` seconds if the table sets one, every quarter of `expiration` plus `eviction` if it has those, and otherwise once a day. The separate per-minute sweep is gone. On LMDB it removed expired records within about a minute, so they now stay on disk longer unless you set `scanInterval`; on RocksDB it never ran, so tables there may now remove a backlog of expired records.
- The field is no longer indexed implicitly. Add `@indexed` to the field to keep filtering or sorting on it through an index; without it, a REST query that only sorts by the field is refused with a 404.
- Records written before 5.2 kept their expiry only in the field. The cleanup scan now gives a record whose expiry is empty its field's timestamp, or removes the record if that has passed, so a record written before 5.2 expires from the first scan after the upgrade on, not before. A record written with `expiresAt: -1` that has a field value is treated the same way, as the LMDB sweep treated it before; to keep a record from expiring, leave its field empty. Keep the directive until each node has run that scan.
