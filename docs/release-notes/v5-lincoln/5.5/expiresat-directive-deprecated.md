---
section: Upgrade Notes
---

### `@expiresAt` Is Deprecated; a Record's Expiry Lives in Its Metadata

The [`@expiresAt`](/reference/v5/database/schema#expiresat) directive is deprecated, and Harper logs a warning for each schema field that declares it. Set a record's expiry with `context.expiresAt` on the write, or give the table an `expiration`. The directive still works: each write copies the field into the record's expiry, which is what reads, search and cleanup use.

What changes for tables that declare `@expiresAt`:

- Search on a table without a source no longer returns a record past its expiry. SQL `UPDATE` and `DELETE` still match it. Tables without the directive keep returning expired records until they are removed.
- Expired records are removed by the table's cleanup scan, which runs every `scanInterval` seconds if the table sets one, every quarter of `expiration` plus `eviction` if it has those, and otherwise once a day. The separate per-minute sweep is gone. On LMDB it removed expired records within about a minute, so they now stay on disk longer unless you set `scanInterval`; on RocksDB it never ran, so tables there may now remove a backlog of expired records.
- The field is no longer indexed implicitly. Add `@indexed` to the field to keep filtering or sorting on it through an index; without it, a REST query that only sorts by the field is refused with a 404.
- Records written before 5.2 carried their expiry only in the field. On the first start after the upgrade, each node reads every record of each such table once, in the background, copies the field into the expiry of those records, and removes the ones already past it. Until then, tables without a source judge them by their field. Keep the directive until then; a record written with `expiresAt: -1` before the node's first upgrade to 5.2 cannot be told apart from these and gets its field's expiry too. Once a 5.5 node has handled a table, the database keeps which records counted, so a restored copy is not judged again by another node's history. A node installed at 5.2 or later converts nothing in a table that kept no such date, and records a node wrote while downgraded below 5.2 are left as they are.
- Adding `@expiresAt` to an existing table applies it only to records written afterwards. On LMDB it used to remove records already stored once their field passed.
