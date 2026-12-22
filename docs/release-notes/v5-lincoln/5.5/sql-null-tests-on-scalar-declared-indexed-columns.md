---
section: SQL
---

### SQL Null Tests on Scalar-Declared Indexed Columns

On the new SQL engine, `IS NULL` and `IS NOT NULL` now read the whole stored value—and `<>` and `NOT IN` apply the same empty-array, object and deduplication rules—on every indexed attribute other than the primary key and scalar-typed `@computed` attributes, including stored scalar-declared columns (`String`, `Int`, `Long`, `Float`, `Boolean`, `Date`, `BigInt`). A stored scalar-declared column can hold arrays or objects after a schema redeclaration (`Any` to `String` reindexes without revalidating), from `sourcedFrom` cache fills (which skip schema validation), or via replication. Before, `IS NULL` on such a column matched stored `[]`, `[null]` and objects keyed by `0: null` (so `UPDATE` and `DELETE` changed or deleted those rows), while `IS NOT NULL`, `<>` and `NOT IN` dropped `[]`, `[null]`, `{}` and `[{}]` and returned multi-element arrays such as `['x', 'y']` twice. Scalar-typed `@computed` attributes still read their index, which keeps the computed value of an invalidated record; the invalidated record itself may no longer hold the attributes its resolver reads.

**Upgrade impact:**

- An `UPDATE` or `DELETE` with `IS NULL` on a stored scalar-declared indexed column holding arrays or objects changes fewer rows (no longer modifying `[]`, `[null]` or `0: null` object rows), and one with `IS NOT NULL`, `<>` or `NOT IN` now also modifies `[]`, `[null]`, `{}` and `[{}]` rows that previously survived.
- SQL `IS NOT NULL`, `<>` and `NOT IN` on any stored non-primary-key indexed column no longer read the secondary index range, even when all stored values are scalars. A statement with no other index-driving condition still runs on the new engine even with `sql.allowFullScan: false` (unless the index was built without null entries, where it follows the fallback contract as before), reading every record from the primary store (an `OR` of them reads every record once per leg). When combined with another indexed condition that matches more rows than `IS NOT NULL`, that other condition now drives the scan.
- A statement with only `IS NOT NULL`, `<>` or `NOT IN` and an `ORDER BY` on a stored non-primary-key indexed column now sorts matching rows in memory instead of streaming from the secondary index: a `LIMIT` no longer stops the read early, more matching rows than `sql.maxSortRows` (1,000,000 by default) exceed the sort limit (failing on `sql.engine: new` and falling back to legacy on `auto`, where `NOT IN` on a scalar column holding arrays returns legacy's extra single-element-array matches), and sort order follows the in-memory comparator (strings longer than the index key limit and mixed numbers and strings left by a redeclaration may order differently than the truncated index).

See [NULL and Omitted Values](/reference/v5/operations-api/sql#null-and-omitted-values).
