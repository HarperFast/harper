---
section: Operations API
---

### `insert` and `upsert` Report the Keys They Generate

A record sent to `insert` or `upsert` without its primary key was stored with a generated key, but the answer listed `null` for it in `inserted_hashes` or `upserted_hashes` (`undefined` over CBOR), so a client could not tell which key the record got. The answer now lists the generated key, and the `put` operation's `put_hashes` is fixed the same way. A SQL `INSERT` that omits the primary key column under `sql.engine: legacy` answered the same way and is fixed too. See the [`insert` operation](/reference/v5/operations-api/operations#insert).
