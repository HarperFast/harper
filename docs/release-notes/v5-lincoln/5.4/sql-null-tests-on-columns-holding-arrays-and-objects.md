---
section: 'SQL'
---

### SQL Null Tests on Indexed Columns Holding Arrays and Objects

On the new SQL engine, `IS NULL` on an indexed column no longer matches an empty array or an array that holds only `null`. Before, `DELETE FROM t WHERE region = 'west' AND tags IS NULL` also deleted the rows where `tags` was `[]` or `[null]`, and an `UPDATE` overwrote them. `IS NOT NULL`, `<>` and `NOT IN` now return those rows, and rows that hold an object, where they skipped them.

The columns affected are indexed attributes that can hold an array or an object: a list such as `[String]`, `Any`, `Bytes`, an `ID` other than the primary key, and an attribute with no declared type, as `create_attribute` creates.

**Upgrade impact:**

- An `UPDATE` or `DELETE` with `IS NULL` on such a column changes fewer rows, and one with `IS NOT NULL`, `<>` or `NOT IN` changes the empty-array and object rows as well.
- `IS NOT NULL` no longer drives an index on such a column, and neither does the null check inside `<>` and `NOT IN`. A statement with no other index-driving condition runs on the legacy engine under `sql.engine: auto`, and is rejected with a 400 error under `sql.engine: new` unless `sql.allowFullScan` is `true`.
- With `sql.allowFullScan: true`, the new engine now runs a statement that has an `ORDER BY` on an indexed attribute other than the primary key and no index-driving condition, as a full scan followed by a sort. Before, it rejected it.
- In REST and Resource API queries, `ne=null` on an indexed `Any`, `ID`, `Bytes` or untyped attribute now returns the records that hold an object, returns each record once, and reads every record when no other indexed condition narrows the query.

See [NULL and Omitted Values](/reference/v5/operations-api/sql#null-and-omitted-values) and [Null and Omitted Values](/reference/v5/rest/querying#null-and-omitted-values).
