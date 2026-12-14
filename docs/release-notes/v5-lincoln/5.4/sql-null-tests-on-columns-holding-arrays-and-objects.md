---
section: 'SQL'
---

### SQL Null Tests on Indexed Columns Holding Arrays and Objects

On the new SQL engine, `IS NULL` on an indexed column no longer matches an empty array or an array that holds only `null`. Before, `DELETE FROM t WHERE region = 'west' AND tags IS NULL` also deleted the rows where `tags` was `[]` or `[null]`, and an `UPDATE` overwrote them. `IS NOT NULL`, `<>` and `NOT IN` now return those rows, and rows that hold an object, where they skipped them.

The columns affected are indexed attributes that can hold an array or an object: a list such as `[String]`, `Any`, `Bytes`, an `ID` other than the primary key, and an attribute with no declared type, as `create_attribute` creates.

**Upgrade impact:**

- An `UPDATE` or `DELETE` with `IS NULL` on such a column changes fewer rows, and one with `IS NOT NULL`, `<>` or `NOT IN` changes the empty-array and object rows as well.
- `IS NOT NULL`, `<>` and `NOT IN` no longer read the index of such a column. A statement with no other index-driving condition still runs on the new engine (unless the index was built without null entries, where it follows the fallback contract as before), and reads every record of the table where it read only the non-null index entries, which costs more on a column that is mostly null. With an `ORDER BY` on an attribute other than the primary key it sorts the matching rows in memory, so a `LIMIT` no longer stops the read early, and more matching rows than `sql.maxSortRows` (1,000,000 by default) exceed the sort limit.
- With `sql.allowFullScan: true`, the new engine now runs a statement that has an `ORDER BY` on an indexed attribute other than the primary key and no index-driving condition, as a full scan followed by a sort. Before, it rejected it.
- A Resource API query that passes `allowFullScan: false` and has only `ne` with `null` on an indexed `Any`, `ID`, `Bytes` or untyped attribute is now refused with a 403 error, as `ne` with any other value already is. Combine it with a condition that uses an index.
- In SQL, an `ORDER BY` on such a column with no other index-driving condition now orders a number and a string by their text, as an `ORDER BY` on an unindexed column does.
- In REST and Resource API queries, `ne=null` on an indexed `Any`, `ID`, `Bytes` or untyped attribute now returns the records that hold an object, returns each record once, and reads every record when no other indexed condition narrows the query.

See [NULL and Omitted Values](/reference/v5/operations-api/sql#null-and-omitted-values) and [Null and Omitted Values](/reference/v5/rest/querying#null-and-omitted-values).
