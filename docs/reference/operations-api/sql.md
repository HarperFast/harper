---
title: SQL
sidebar_position: 30
sidebar_label: 'SQL'
---

<!-- Source: versioned_docs/version-4.7/reference/sql-guide/index.md (primary) -->
<!-- Source: versioned_docs/version-4.7/reference/sql-guide/functions.md -->
<!-- Source: versioned_docs/version-4.7/reference/sql-guide/date-functions.md -->
<!-- Source: versioned_docs/version-4.7/reference/sql-guide/json-search.md -->
<!-- Source: versioned_docs/version-4.7/reference/sql-guide/sql-geospatial-functions.md -->
<!-- Source: versioned_docs/version-4.7/reference/sql-guide/features-matrix.md -->
<!-- Source: versioned_docs/version-4.7/reference/sql-guide/reserved-word.md -->
<!-- Source: versioned_docs/version-4.7/developers/operations-api/sql-operations.md -->

:::info Harper 5.2 introduces a new SQL engine
As of Harper 5.2, SQL runs on a new engine built directly on Harper's indexed storage and Resource API. Queries that can be planned against an index now execute as streaming, index-driven operations with memory bounded by the size of the result — not the size of the table. Queries the engine can't plan against an index automatically fall back to the legacy execution path, returning the legacy engine's results (which [differ from the new engine's in a few behaviors](#behavior-changes-from-the-legacy-engine), such as `LIKE` case sensitivity) with the older full-scan cost — each fallback is logged at the `info` level (`SQL engine v2 fallback: ...`) with the reason, so you have direct visibility into which queries aren't being planned. See [Query Performance](#query-performance) for how to keep your queries on the fast path.

For your most performance-critical production read paths, the [REST interface](../rest/overview.md) remains the recommended choice — it provides a stable, cacheable, index-driven contract. SQL is well suited to ad-hoc investigation, administrative queries, joins, and reporting.
:::

Harper includes a SQL interface supporting SELECT, INSERT, UPDATE, and DELETE operations. Tables are referenced using `database.table` notation (e.g., `dev.dog`).

## Operations API

SQL queries are executed via the Operations API using the `sql` operation:

- `operation` _(required)_ — must be `sql`
- `sql` _(required)_ — the SQL statement to execute

### Select

```json
{
	"operation": "sql",
	"sql": "SELECT * FROM dev.dog WHERE id = 1"
}
```

### Insert

```json
{
	"operation": "sql",
	"sql": "INSERT INTO dev.dog (id, dog_name) VALUE (22, 'Simon')"
}
```

Response:

```json
{
	"message": "inserted 1 of 1 records",
	"inserted_hashes": [22],
	"skipped_hashes": []
}
```

### Update

```json
{
	"operation": "sql",
	"sql": "UPDATE dev.dog SET dog_name = 'penelope' WHERE id = 1"
}
```

Every `SET` expression reads the row as it was before the `UPDATE`, so `SET a = b, b = a` swaps two columns and `SET qty = qty + 5, total = qty * 2` computes `total` from the old `qty`. <VersionBadge type="changed" version="v5.4.0" /> A column assigned more than once takes every assignment in order, each reading the value the one before it produced: `SET qty = qty + 2, qty = qty + 3` adds 5, and `SET qty = 20, qty = qty + 5` sets 25. On the legacy engine only the last assignment counts.

On the new engine, `SET col = col + N` (or `col - N`) on a column that holds a number or a `BigInt` is applied as an atomic increment, so concurrent updates of the same row do not lose increments; the legacy engine writes the computed value. On a value that is neither, the column gets the expression's result, as any other `SET` would: `NULL + 5` is `NULL`. <VersionBadge type="changed" version="v5.5.0" /> `N` can be quoted, as an integer beyond 2^53 must be to stay exact: `SET big = big + '9007199254740993'`. A quoted `N` is added atomically only to a `BigInt`; a column holding a number gets the computed value, as with any other `SET`. On a `BigInt`, `N` must be a whole number, as for any [BigInt arithmetic](#bigint-arithmetic): `SET big = big + 0.5` is rejected with a 400 error and changes no row. Before v5.5.0 it failed with a 500 error, and the legacy engine (and `auto` when the statement fell back to it) failed `SET big = big + 1` with a 500 error.

### Delete

```json
{
	"operation": "sql",
	"sql": "DELETE FROM dev.dog WHERE id = 1"
}
```

---

## SELECT Syntax

```sql
SELECT * FROM dev.dog
SELECT id, dog_name, age FROM dev.dog
SELECT * FROM dev.dog ORDER BY age
SELECT * FROM dev.dog ORDER BY age DESC
SELECT DISTINCT breed_id FROM dev.dog
SELECT COUNT(*) FROM dev.dog WHERE age > 3
```

### Joins

Supported join types: `INNER JOIN`, `LEFT [OUTER] JOIN`, `RIGHT [OUTER] JOIN`, `FULL OUTER JOIN`, `CROSS JOIN`.

```sql
SELECT d.id, d.dog_name, b.name
FROM dev.dog AS d
INNER JOIN dev.breed AS b ON d.breed_id = b.id
WHERE d.owner_name IN ('Kyle', 'Zach')
ORDER BY d.dog_name
```

### NULL and Omitted Values

`WHERE` treats an omitted attribute as `NULL`:

- `IS NULL` matches records that store `null` and records that omit the attribute. `IS NOT NULL` matches the rest.
- `<>` and `NOT IN` with non-null values exclude `NULL` and omitted values.
- <VersionBadge type="changed" version="v5.4.0" /> With the default `auto` engine, a range (`<`, `<=`, `>`, `>=`, `BETWEEN`) compared with a `NULL` literal matches no rows. Before v5.4.0, it could fail with an `Invalid value for attribute` error, and `BETWEEN NULL AND x` could return rows whose value is `NULL`. This change is pending release; see [Match null and omitted values the same way whether a condition leads the scan or filters](https://github.com/HarperFast/harper/pull/3925).

<VersionBadge type="changed" version="v5.4.6" /> An empty array, an array that holds only `null`, and an object are values, not `NULL`: `IS NULL` does not match them and `IS NOT NULL` does. On an indexed column, `<>` is true for an array that is empty or holds an element other than the value, so `tags <> 'sale'` matches `[]` and `['sale', 'new']` and does not match `['sale']`. `NOT IN (a, b)` is `<> a AND <> b`, and a different element can satisfy each, so `tags NOT IN ('sale', 'new')` matches `['sale', 'new']`. Before v5.4.6, the new engine read such a column by its elements when the column was indexed: `IS NULL` also matched `[]` and `[null]`, so an `UPDATE` or `DELETE` with it changed those rows, and `IS NOT NULL`, `<>` and `NOT IN` skipped them, along with objects in some plans.

This affects an indexed attribute that can hold an array or an object: a list such as `[String]`, `Any`, `Bytes`, an `ID` other than the primary key, or an attribute with no declared type, as `create_attribute` creates. On such an attribute these predicates do not read an index: the new engine checks them against each row another index-driving condition selects, and a statement with no such condition reads every record for `IS NOT NULL`, `<>` or `NOT IN` (an `OR` of them reads every record once for each), then sorts the rows in memory if it has an `ORDER BY` on an attribute other than the primary key, up to `sql.maxSortRows` (1,000,000 by default). On an index built without null entries, such a statement follows [the fallback contract](#the-fallback-contract) instead. Inside an `OR` that also holds a condition no index can check (one on an unindexed attribute, or a null test on an index built without null entries), the new engine compares an array as one value, as it does for an unindexed column, so `tags <> 'sale'` there also matches `['sale']`.

Use `IS NULL` and `IS NOT NULL` to test for `NULL`. REST and Resource API conditions follow different rules: `ne` with a non-null value matches null and omitted values, and a `null` lower bound means no lower bound. See [Null and Omitted Values](../rest/querying.md#null-and-omitted-values).

### Falsy, Blank and NaN Values

<VersionBadge type="changed" version="v5.4.0" />

These rules apply to a statement the new engine runs. Under the default `auto` engine, a statement with no index-driving condition (and no `ORDER BY` on the primary key) falls back to the legacy engine, `UPDATE` and `DELETE` included, unless `sql.allowFullScan` is `true`, and keeps the legacy results. With `qty` unindexed, `DELETE FROM data.t WHERE qty <> 0` leaves a row with `qty = ''` alone, because the legacy engine excludes blank strings from `<>`, while `WHERE grp = 'a' AND qty <> 0` (with `grp` indexed) deletes it. The legacy engine already matches blank strings with `qty NOT IN (0)`. See [The fallback contract](#the-fallback-contract).

A bare value used as a condition, such as `WHERE active` or `ON a.id = b.id AND b.active`, selects a row only when the value is truthy: `false`, `0`, `NaN`, an empty string, a `0n` BigInt and `NULL` never select it, in `SELECT`, `UPDATE` or `DELETE`. Any other string, including `'0'` and `'   '`, selects it. Before v5.4.0, the new engine also selected rows whose value was `0`, `''` or `NaN` (in a `WHERE`, `HAVING` or join `ON`), so an `UPDATE` or `DELETE` could change those rows.

On the new engine, comparisons and arithmetic operators do not read an empty or whitespace-only string as a number:

- It is not equal to any number: `qty = 0` and `qty IN (0)` do not match it, and `qty <> 0` and `qty NOT IN (0)` do. Before v5.4.0, the new engine read it as `0`.
- In `<`, `<=`, `>`, `>=` and `BETWEEN` against a number, a string that is not a number sorts after every number, as indexes and REST conditions order it, whether or not the column is indexed: `qty > 0` matches `''` and `'x'`, and `qty <= 0` matches neither.
- Arithmetic on it is `NaN`, as it is for any other string that is not a number, so `SET total = qty * 2` and `SET qty = qty + 1` store `NaN` for `qty = ''` (returned as `null` in JSON). Functions such as `ABS` and `ROUND`, and aggregates such as `SUM` and `AVG`, still read it as `0`.

`NaN` has no order: on a column without an index, `<`, `<=`, `>`, `>=`, `BETWEEN` and `NOT BETWEEN` with a `NaN` value are `NULL` and match no row. An index sorts a stored `NaN` above every number, so a range the index answers, such as `score > 0` on an indexed `score`, still matches it. A `NaN` join key matches nothing. With a `NULL` bound, `NOT BETWEEN` now matches a value the other bound already excludes (`5 NOT BETWEEN NULL AND 1`), as `NOT (v >= NULL AND v <= 1)` does.

### Quoted Values on Indexed Columns

<VersionBadge type="changed" version="v5.5.0" />

On the new engine, a condition on an indexed column with a quoted value selects the rows the same condition selects on an unindexed column, except in the cases listed below. Before v5.5.0, the index read a quoted value as a REST URL value, so `UPDATE` and `DELETE` could change the wrong rows:

- `''` and `'null'` matched the rows with no value on a typed column: `count = 'null'` on an indexed `Int` matched `NULL`. They match nothing now, and `count < ''` matches every number, since a string that is not a number sorts after every number.
- `'$a'`, the REST shorthand for a base-36 number, matched `10` on an `Int` column. It matches nothing now.
- On a column with no declared type, `tag = '123'` matched only the string, and `<`, `<=`, `>`, `>=`, `<>` and `NOT IN` read `'123'` as the number, `'null'` as `NULL` and `'true'` as `true`. Now `tag = '123'` still matches only the string, `tag <> '123'` and `tag NOT IN ('123')` exclude both `123` and `'123'`, `tag IN ('123')` matches both, and a range compares a quoted number with stored numbers by number, with stored strings as text and with booleans as 0 or 1. `'null'` and `'true'` are strings, except that `= 'true'` and `<> 'true'` still also match the boolean.
- A quoted value that is not a number, such as `count < 'zz'` or `amount = '$a'`, was a 400 error on an indexed `Int`, `Float` or `Date` column, or ran on the legacy engine under `auto`. It runs on the new engine now.
- On an indexed `Date` column, a range against text that is no date, such as `created < 'null'`, is a 400 error under `auto` and `new` when it is a condition on that table alone (not in a join's `ON`, an `OR` across a join or the `WHERE` of a `LEFT JOIN`'s right side). Equality with such text matches nothing.
- A comparison with `NULL`, such as `count <> NULL`, matches no row.
- On a column with no declared type, a quoted integer beyond 2^53, or a quoted decimal that reads as an integer, is compared row by row: one double is the key of several integers. Such a condition does not drive the statement, and alone it is a 400 error.
- On a column with no declared type, `BETWEEN` with quoted ISO dates compares stored numbers and dates by time, as `<`, `<=`, `>` and `>=` already did: `__createdtime__ BETWEEN '2024-01-01T00:00:00Z' AND '2024-02-01T00:00:00Z'` now selects that window. It matched no number before.

These cases still differ between an indexed and an unindexed column. A `Date` column's index equates a date with a matching quoted date or epoch number, which an unindexed `Date` column does not ([#4151](https://github.com/HarperFast/harper/issues/4151)); on a column with no declared type, a quoted ISO date in `<`, `<=`, `>`, `>=` or `BETWEEN` compares stored numbers and dates by time, and in `<>`, `IN` and ranges a quoted epoch such as `'123'` also matches a stored date. On an indexed column with no declared type, `tag = '123'` matches only the string, as the legacy engine's `=` does, where an unindexed one also matches `123`. An indexed list matches when one element does. `= 'true'` and `= 'false'` also match the boolean on an indexed column. An unquoted number compared with a column with no declared type, an `ID` column or a `String` column (or, in `=` and ranges, a quoted number compared with an `ID` column or a list with no element type, which is sought only as text), does not match a stored string that reads as that number (`v = 5` and `'05'`), and `>` and `>=` with it match every stored string.

A join on an indexed column pairs the rows a join on an unindexed column pairs, except that on a column with no declared type a `BigInt` key and a number of the same value can fail to pair when another indexed condition on the joined table is more selective, and that an array, object or binary key can be refused (below). `''`, `'null'` and `'$a'` no longer match `NULL` or `10`, a quoted number no longer matches a number (a `String` key joined to an indexed `Int` key matches only when both hold the same type, as on an unindexed column), and `-5.5` joined to an indexed `Int` column matches nothing instead of failing. A join key that is an array, an object or a binary value is a 400 error when the joined column has a secondary index; a join to a primary key looks up an array of scalars or a binary key as one value.

### BigInt Values

<VersionBadge type="changed" version="v5.4.4" />

On the new engine, a `BigInt` value is compared, ordered and grouped as the number of the same value, at full precision:

- `=`, `<>`, `<`, `<=`, `>`, `>=`, `IN` and `BETWEEN` compare a `BigInt` with a number, another `BigInt` or a numeric string by value: `balance < 50` matches `9n` and not `100n`, and `balance = 100` and `balance = '100'` both match `100n`.
- `ORDER BY`, `MIN` and `MAX` order `BigInt` values numerically, and tell `9007199254740993n` from `9007199254740992n`.
- `DISTINCT`, `GROUP BY`, `MODE` and `DISTINCT_ARRAY` treat a `BigInt` and a number of the same value as one value. A `BigInt` and a string stay two values there, as a number and a string do. `NULLIF(balance, 100)` is `NULL` for `100n`; `NULLIF` does not read a string as a number, so `NULLIF(balance, '100')` returns `100n`.

Before v5.4.4, a condition on a `BigInt` that no index answered compared it as text. With only `category` indexed, `WHERE category = 'a' AND balance < 50` selected `100n` and `-100n` and skipped `9n`, in `SELECT`, `UPDATE` and `DELETE`; `=` and `IN` matched no `BigInt`. `ORDER BY` on an unindexed `BigInt` column sorted as text, `MIN` and `MAX` could return either of two values that differ only beyond 2^53, and `DISTINCT`, `GROUP BY` and `MODE` over `BigInt` values, and a join on an unindexed `BigInt` column, failed with an error.

A numeric literal is read as a double, so an unquoted integer beyond 2^53 is rounded before it is compared: `balance = 9007199254740993` matches `9007199254740992n`. Quote it to compare it exactly: `balance = '9007199254740993'`. A quoted number is compared with a `BigInt` exactly in any form (`'9007199254740993.0'`, `'9.007199254740993e15'`, `'100.5'`), not as the double it would round to.

An index on a `BigInt` column answers a condition whose bound is an integer, written as a number or as a quoted integer. Any other bound (a fraction, an exponent form, a blank string, a boolean) is compared row by row, with the result it has on an unindexed column: `balance < 9.5` matches `9n`, `balance = '1e2'` matches `100n`, and a blank string or a boolean equals no `BigInt`. Such a condition does not drive the statement: when nothing else does (and `sql.allowFullScan` is off), the statement is rejected with a 400 error under `auto` and `new` alike, rather than run on the legacy engine, which reads such a bound differently. Before v5.4.4, a fraction or an exponent form on an indexed `BigInt` column was rejected with a 400 error, a string of spaces matched `0n`, an empty string matched the rows with no value, `IN` with an unquoted integer beyond 2^53 also matched the integer the rounded value prints as, and an `IN` list of one string on an indexed column failed with an error.

A join matches a `BigInt` with a number of the same value (`100n` joins `100`), whether or not the joined column is indexed. One case differs: on an indexed column with no declared type, a join that also filters the joined table by another indexed condition can miss a row that stores the value as the other of the two types. Before v5.4.4, a `BigInt` joined to an indexed `Int`, `Long` or `Float` column, and a number with a fraction joined to an indexed `BigInt` column, were rejected with a 400 error, and a string or boolean joined to an indexed `BigInt` column was read as a number.

#### BigInt Arithmetic

<VersionBadge type="changed" version="v5.5.0" />

Arithmetic, math functions and numeric aggregates compute a `BigInt` exactly, on both engines:

- `+`, `-`, `*`, `/` and `%` with a `BigInt` operand are integer arithmetic, as in JavaScript: the result is a `BigInt`, and `/` truncates toward zero, so `7n / 2` is `3n`. The other operand must be a whole number: a number, a `BigInt`, or a string that spells an integer in any form a comparison reads exactly (`'9007199254740993'`, `'1e2'`). A fraction, a string that is not an integer and a zero divisor are rejected with a 400 error. The legacy engine's bitwise operators (`^`, `&`, `|`, `<<`, `>>`) follow the same rules, and its `+` joins a string as text only when neither operand is a `BigInt`.
- `ABS` and `ROUND` return the exact `BigInt`; `ROUND` to negative places rounds a tie up, as it does a number. The legacy engine runs the other math functions (under `auto` too, since the new engine does not have them): `CEIL` and `FLOOR` return the `BigInt`, `SQRT` returns the `BigInt` root of a perfect square and otherwise the nearest number, and `POWER` of a whole base to a whole exponent returns the exact `BigInt`, or the nearest number for a negative exponent. `EXP`, `RANDOM`, and `POWER` with a fractional base or exponent, read a `BigInt` as a number.
- `SUM`, `AVG`, `MEAN`, `PROD`, `MEDIAN` and `MAD`, and on the legacy engine `TOTAL`, `VAR`, `VARP`, `STDEV`, `STDEVP` and window `SUM` and `AVG`, compute a group that holds a `BigInt` value exactly: a whole result is a `BigInt`, and any other is the nearest number. `AVG` of `1n` and `2n` is `1.5`. A string that spells an integer does not make a group exact on its own. Every value of such a group is read the same way, wherever its `BigInt` comes: a string that spells an integer is that integer, a `NULL` or a value with no numeric reading is skipped and not counted (`VARP` and `STDEVP` count a `NULL` as `0`, as they do beside numbers), and a fraction is added or multiplied as a number (the `VAR` family squares it exactly), so fractions are as approximate as numbers are, and their rounding can depend on row order as a number sum's does. A product whose fractions rounded is the nearest number, even when it looks whole. On the legacy engine, `SUM` over a function such as `COALESCE(n, big)` adds every row's value in such a group. A group of only `0n` sums to `0n`. A group with no `BigInt` gives a number, reading a string as [Aggregate](#aggregate) describes.
- A `BigInt` result longer than 2^20 bits (about 315,000 digits) is rejected with a 400 error. A `BigInt` result written to an `Int`, `Long` or `Float` column is rejected with a 400 error, as any `BigInt` a SQL statement writes there is.

A `BigInt` result is written to JSON as its digits, which a JSON client may round beyond 2^53; CBOR and MessagePack keep it exact.

Before v5.5.0, the new engine returned `NaN` for arithmetic on a `BigInt`, except the `SET col = col + N` increment, and `ABS`, `ROUND` and the numeric aggregates read a `BigInt` as a double: they rounded a value beyond 2^53 and returned `null` from 2^1024. The legacy engine failed with a 500 error on a `BigInt` beside a number in arithmetic, in `ABS`, `CEIL`, `FLOOR`, `SQRT`, `POWER`, `EXP` and `RANDOM`, and in `SUM` over `0n` and another value, over a `NULL` beside a `BigInt`, and over `COALESCE(big, 0)`. Its `ROUND` rounded a `BigInt` as a double, its `AVG` of `BigInt` values truncated, and `MEDIAN`, `PROD`, `MODE`, `MAD`, `MEAN` and `VAR` failed with an error for every value, `BigInt` or not.

### Relationship Columns

<VersionBadge type="changed" version="v5.4.0" />

A `@relationship` attribute is a column whose value is the related record. Reading it reads the related table, so it follows the role's permissions on that table, as REST and the NoSQL operations do. Super users and roles that can read the related table see the whole related record.

- A statement that reads a relationship whose related table the role cannot read returns HTTP 403, wherever the column appears: the select list or an alias, `WHERE`, `ORDER BY`, `GROUP BY`, an aggregate, a join, legacy SQL's `->`, or the rows an `UPDATE` or `DELETE` reads. `SELECT *` leaves that relationship out.
- With `attribute_permissions` on the related table, the related record holds only the attributes the role may read, in every one of those uses. An `UPDATE` that copies the relationship into another attribute never stores an attribute the role cannot read.
- Legacy SQL evaluates a relationship column's value as data: member access (`dept->name`) and functions such as `SEARCH_JSON` see the related record SQL returns for that column, never a further relationship of it, except for super users. In a `SELECT`, a related attribute the role cannot read is absent (`dept->budget` is null). An `UPDATE` or `DELETE` would pick or compute rows by that absent value, so there member access through a relationship returns HTTP 403 when its path names a table or attribute the role cannot read, or when it does not follow the relationship column directly with literal member names (`COALESCE(dept, x)->name`).

```sql
-- the role can read Emp, and Dept's id and name but not its budget
SELECT id, dept FROM data.Emp WHERE id = 'e1'
-- [{ "id": "e1", "dept": { "id": "d1", "name": "Eng" } }]
```

---

## Query Performance

Harper 5.2's SQL engine maps SQL clauses onto Harper's native indexed storage. When a query can be planned against an index, it runs as a streaming, index-driven operation with memory bounded by the size of the result — not the size of the table. When it can't, the engine falls back to the legacy path, which fetches candidate rows and evaluates the query in memory, with cost and memory growing with the number of rows scanned. This section describes the default `auto` mode; see [The fallback contract](#the-fallback-contract) for `sql.engine: new` and `sql.allowFullScan`.

On any non-trivial table the difference between these two paths is large.

:::caution Full-scan fallback cost
A fallback isn't just "slower" — it means every row in the table is read and evaluated in memory for that query, with no bound from the result size. On a large table this can be the difference between a sub-millisecond lookup and a scan that reads millions of rows. The rules below keep your queries on the fast path; see [Queries that fall back to a full scan](#queries-that-fall-back-to-a-full-scan-avoid-on-large-tables) for what to avoid.
:::

### Index your predicates, sorts, and join keys

The single most important factor is whether the attributes you filter, sort, and join on are indexed. An equality or range filter on an indexed attribute becomes an index lookup; the same filter on an un-indexed attribute forces a full scan. Define indexes on the attributes your queries actually constrain.

### Queries that run efficiently (index-served)

These map directly to indexed storage operations:

- **Primary-key lookups** — `WHERE id = ...`, `WHERE id IN (...)`.
- **Equality and `IN` on an indexed attribute** — `WHERE status = 'active'`, `WHERE breed_id IN (1, 2, 3)`.
- **Range predicates on an indexed attribute** — `<`, `<=`, `>`, `>=`, and `BETWEEN` (compiled to a bounded index range).
- **`OR` of indexed predicates** — `WHERE a = 1 OR b = 2` is served as a union of index scans, provided **every** branch is an index-driving predicate on an indexed attribute.
- **Prefix `LIKE` on an indexed scalar `String` column** — `WHERE name LIKE 'Har%'` compiles to an indexed `starts_with` scan. The new engine matches it case-sensitively; see [LIKE Pattern Matching](#like-pattern-matching).
- **`ORDER BY` on an indexed attribute, combined with an indexed `WHERE`** — served directly from index order, with no separate in-memory sort; `LIMIT`/`OFFSET` push into the scan so only the rows you return are read. Without an index-driving `WHERE` condition, an `ORDER BY` on a _secondary_ indexed attribute runs on the legacy path — except when sorting on the table's **primary key**, which drives the scan from the primary key's natural index order even with no `WHERE` clause. On a column with no declared type, a range with a quoted bound streams in index order only when it is the statement's only condition and the sort is on that column; otherwise the rows are sorted in memory, up to `sql.maxSortRows`, past which `auto` runs the statement on the legacy engine.
- **`GROUP BY` on an indexed attribute, combined with an indexed `WHERE`** — aggregates stream group-by-group with O(1) memory per group (memory is bounded by the group count; every matching row is still read). Without an index-driving `WHERE` condition, a `GROUP BY` currently runs on the legacy path.
- **`INNER`/`LEFT JOIN` on an indexed join key** — executed as an index-nested-loop join (stream the outer table, probe the inner by index). Keep the join key indexed on the inner (probed) table.
- **Column projections** — selecting a subset of columns pushes down so only those attributes are read.

### Queries that fall back to a full scan (avoid on large tables)

These can't be served from an index. Under the default `auto` mode with `sql.allowFullScan` off, the engine falls back to the legacy full-scan path, so cost and memory grow with table size. Under `sql.engine: new`, a statement the new engine can't plan is rejected with a 400 error instead, and `sql.allowFullScan: true` lets the new engine scan the table for a filter it can't serve from an index (see [The fallback contract](#the-fallback-contract)):

- **Filters on un-indexed attributes** — any equality, range, or `IN` on an attribute with no index, _when it's the only predicate_. Combined via `AND` with an indexed predicate, it's applied as a cheap residual filter after the index narrows the scan, and the query stays index-served overall — it's only a standalone un-indexed filter (or one joined by `OR`) that forces a full scan.
- **`OR` where a branch isn't index-driving** — e.g. `WHERE a = 1 OR b = 2` when `b` is un-indexed, or `WHERE a = 1 OR name LIKE '%x%'`. A single un-indexed (or non-index-comparator) branch taints the whole disjunction and forces a scan. When **every** branch is an indexed, index-driving predicate, the `OR` stays on the fast path (see above).
- **Suffix / substring `LIKE`** — `LIKE '%x'` and `LIKE '%x%'` (only prefix `LIKE 'x%'` is index-served). A suffix/contains `LIKE` combined (via `AND`) with an indexed predicate is applied as a cheap residual filter on the indexed result, so pair it with an indexed condition. That runs the statement on the new engine, where `LIKE` is [case-sensitive](#case-sensitivity-depends-on-the-engine).
- **`!=` / `<>` and `NOT` negations** — matching "everything except" a value can't use an index.
- **`ORDER BY` with no indexed filter to drive it** — a table-wide ordered scan on an un-indexed sort key.
- **`SEARCH_JSON`** — evaluates JSONata over each candidate row's nested JSON; it is not index-backed. Narrow the candidate set with an indexed `WHERE` condition first.
- **`RIGHT`/`FULL OUTER JOIN`, no-`WHERE` `UPDATE`/`DELETE`, `COUNT(DISTINCT ...)`** — the new engine doesn't plan these yet, so they run on the legacy engine (legacy results and cost).

Note that `UNION`, sub-`SELECT`, and `INSERT … SELECT` are not supported by either engine — see the [Features Matrix](#features-matrix). An INSERT must list its columns and give its rows with `VALUES`: `INSERT … SELECT`, `INSERT … SET`, `INSERT … DEFAULT VALUES`, `VALUES` with no column list and a `VALUES` row that is not a parenthesized list return a 400 error naming the form.

### The fallback contract

The engine runs in `auto` mode by default: it executes every query it can plan on the new engine and transparently falls back to the legacy engine for anything it can't. A query that falls back returns exactly what the legacy engine would, at the legacy engine's cost. This includes `UPDATE` and `DELETE`: the engine plans the statement's `WHERE` as it plans a `SELECT`'s, so with `sql.allowFullScan` off, one with no index-driving condition falls back before it changes any row, and the legacy engine picks the rows to change. Fallbacks are logged (`SQL engine v2 fallback: ...`) with the reason, which is a useful signal for finding queries worth an added index or a reshape. They are logged at the `info` level, below the default `warn`, so set [`logging.level`](../logging/configuration.md#logginglevel) to `info` to see them. (Where the two engines differ, which engine runs a statement decides its results: for queries the new engine _does_ plan, it corrects a few long-standing legacy quirks, and `LIKE` matches differently — see [Behavior changes from the legacy engine](#behavior-changes-from-the-legacy-engine).)

The new engine does not model the constructs below, so `auto` runs a statement that uses one on the legacy engine, and `new` rejects it with a 400 error. They are `UNION`, `EXCEPT` and `INTERSECT`, `DISTINCT ON`, `SELECT VALUE`, `ROW`, `COLUMN`, `MATRIX`, `INDEX` and `RECORDSET`, window functions (`OVER`), `ORDER BY` with `COLLATE NOCASE`, `ASC NULLS FIRST`, `DESC NULLS LAST` and the other `NULLS` forms that follow `ASC` or `DESC`, or a column position (`ORDER BY 2`), `MAX` or `MIN` with more than one argument, `EXISTS`, JavaScript and JSON object expressions (the legacy engine fails a sub-`SELECT` or `EXISTS` inside `UPDATE` and `DELETE`, and any JavaScript expression in `SELECT` or in a `WHERE` clause; a bare JavaScript expression in `INSERT VALUES` or `UPDATE SET` is still stored as text). <VersionBadge type="changed" version="v5.5.0" /> Before v5.5.0 the new engine ran such a statement without the construct, which could return the wrong rows or change the wrong records. The legacy engine does not apply `NULLS FIRST` or `NULLS LAST`: a null sorts where plain `ASC` or `DESC` puts it. `SELECT ... INTO`, `PIVOT` and `UNPIVOT` are rejected with a 400 error in `auto` as well, because the legacy engine runs a statement's text, which is written without those clauses, so a fallback would return the plain rows and skip the write; `sql.engine: legacy` still does. A role that cannot read a column cannot use it in `DISTINCT ON`.

The `sql.engine` setting in the [configuration file](../configuration/overview.md) selects the mode, and the `HARPER_SQL_ENGINE` environment variable overrides it:

- `auto` (default) — runs each statement on the new engine when it can, and on the legacy engine otherwise.
- `new` — runs every statement on the new engine. A statement the new engine can't plan is rejected with a 400 error instead of falling back.
- `legacy` — runs every statement on the legacy engine.

By default (`sql.allowFullScan: false`), the new engine does not run a query that has neither an index-driving condition nor an `ORDER BY` on the primary key, which is one reason `auto` falls back. With `sql.allowFullScan: true`, the new engine runs such a query as a full scan instead of falling back (under `auto`) or rejecting it (under `new`). A full scan on the new engine is not a fallback, so it is not logged.

### Behavior changes from the legacy engine

For queries the new engine plans (the default under `auto`), `LIKE` is case-sensitive and a handful of non-standard legacy behaviors are corrected, so you may see different results after upgrading:

- **Aggregates over an empty result set** return `NULL` for `SUM`, `AVG`, `MIN`, and `MAX` (and `0` for `COUNT`), per the SQL standard. The legacy engine returned `0` for `SUM` and omitted `MIN`/`MAX` from the response entirely.
- **`MIN`/`MAX` over text columns** return the lexicographically smallest/largest value. The legacy engine produced no result for string `MIN`/`MAX`.
- **`NULL` never equals `NULL` in a join key.** Rows whose join key is `NULL` on either side no longer match each other (three-valued logic). The legacy engine incorrectly joined `NULL` to `NULL`.
- **`OFFSET` past the end of a result returns no rows.** The legacy engine could still return rows when the `OFFSET` exceeded the number of matches.
- **`LIKE` is case-sensitive, and `[...]` in a pattern is literal text.** The legacy engine matches case-insensitively and reads `[...]` as a character class. Under `auto`, adding or removing an index, or changing the other conditions in a statement, can move it between engines, which changes the rows a `LIKE` matches, including the rows an `UPDATE` or `DELETE` changes. See [LIKE Pattern Matching](#like-pattern-matching).
- **A blank string is not a number.** On the legacy engine, `qty <> 0` and `qty > 0` exclude `''` and whitespace-only strings. The new engine orders them after every number, as it does any string that is not a number, so both match them; see [Falsy, Blank and NaN Values](#falsy-blank-and-nan-values).
- **A column assigned more than once in an `UPDATE` takes every assignment**, in order: `SET qty = qty + 2, qty = qty + 3` adds 5. The legacy engine kept only the last assignment, so under `auto` an `UPDATE` that falls back (no `WHERE`, or no index-driving condition) still does. See [Update](#update).
- **A `NULL`-valued expression result is returned as an explicit `null`** rather than omitted from the row. A computed column or `COALESCE` that evaluates to `NULL` — or `UPPER(<null>)` — now yields `null` (the legacy engine dropped the key, and `UPPER` of a `NULL` returned the literal string `"NULL"`).

These differences apply whenever the new engine serves the query — not on fallbacks. If your application depended on the legacy behavior, adjust your queries accordingly. For how `WHERE` compares `NULL` and omitted values, including the v5.4.0 change to ranges compared with `NULL`, see [NULL and Omitted Values](#null-and-omitted-values).

### Practical guidance

- Index every attribute you filter, sort, or join on — but no more than that. Each index adds storage and write-time maintenance cost, so index for your actual query patterns rather than every attribute in the table.
- Prefer prefix `LIKE 'x%'` over `LIKE '%x%'`; back a substring search with a separate indexed predicate, or model it as a dedicated indexed attribute.
- Constrain the row set with an indexed `WHERE` before leaning on `ORDER BY`, `GROUP BY`, joins, or `SEARCH_JSON`.
- Reach for the [REST interface](../rest/overview.md) on your hottest production read paths for a cacheable, index-driven contract; keep SQL for ad-hoc investigation, joins, and reporting.

---

## Features Matrix

| INSERT                             |     |
| ---------------------------------- | --- |
| Values — multiple values supported | ✔   |
| Sub-SELECT                         | ✗   |

| UPDATE         |     |
| -------------- | --- |
| SET            | ✔   |
| Sub-SELECT     | ✗   |
| Conditions     | ✔   |
| Date Functions | ✔   |
| Math Functions | ✔   |

| DELETE     |     |
| ---------- | --- |
| FROM       | ✔   |
| Sub-SELECT | ✗   |
| Conditions | ✔   |

| SELECT              |     |
| ------------------- | --- |
| Column SELECT       | ✔   |
| Aliases             | ✔   |
| Aggregate Functions | ✔   |
| Date Functions      | ✔   |
| Math Functions      | ✔   |
| Constant Values     | ✔   |
| DISTINCT            | ✔   |
| Sub-SELECT          | ✗   |

| FROM             |     |
| ---------------- | --- |
| Multi-table JOIN | ✔   |
| INNER JOIN       | ✔   |
| LEFT OUTER JOIN  | ✔   |
| LEFT INNER JOIN  | ✔   |
| RIGHT OUTER JOIN | ✔   |
| RIGHT INNER JOIN | ✔   |
| FULL JOIN        | ✔   |
| UNION            | ✗   |
| Sub-SELECT       | ✗   |
| TOP              | ✔   |

| WHERE            |     |
| ---------------- | --- |
| Multi-Conditions | ✔   |
| Wildcards        | ✔   |
| IN               | ✔   |
| LIKE             | ✔   |
| AND, OR, NOT     | ✔   |
| NULL             | ✔   |
| BETWEEN          | ✔   |
| EXISTS, ANY, ALL | ✔   |
| Compare columns  | ✔   |
| Date Functions   | ✔   |
| Sub-SELECT       | ✗   |

| GROUP BY              |     |
| --------------------- | --- |
| Multi-Column GROUP BY | ✔   |

| HAVING                        |     |
| ----------------------------- | --- |
| Aggregate function conditions | ✔   |

| ORDER BY              |     |
| --------------------- | --- |
| Multi-Column ORDER BY | ✔   |
| Aliases               | ✔   |

---

## Functions

### Aggregate

| Function               | Description                                           |
| ---------------------- | ----------------------------------------------------- |
| `AVG(expr)`            | Average of a numeric expression.                      |
| `COUNT(col)`           | Count of rows matching the criteria (nulls excluded). |
| `MAX(col)`             | Largest value in a column.                            |
| `MIN(col)`             | Smallest value in a column.                           |
| `SUM(col)`             | Sum of numeric values.                                |
| `GROUP_CONCAT(expr)`   | Comma-separated string of non-null values.            |
| `ARRAY(expr)`          | Returns a list of data as a field.                    |
| `DISTINCT_ARRAY(expr)` | Returns a deduplicated list.                          |

<VersionBadge type="changed" version="v5.5.0" />

`SUM`, `AVG`, `MEAN`, `PROD`, `MEDIAN` and `MAD`, and on the legacy engine `TOTAL`, `VAR`, `VARP`, `STDEV`, `STDEVP` and window `SUM` and `AVG`, read a string as the number it spells, on both engines: `SUM` of `1`, `'2'` and `3` is `6`. A string that spells no number, such as `'N/A'`, is skipped and not counted, as a `NULL` is, so `AVG` of `1`, `'N/A'` and `3` is `2`. An empty or whitespace-only string is read as `0`. Over a group that holds only skipped values, `SUM` and `AVG` return no value and `TOTAL` returns `0`, as over a group of only `NULL` values. For a group that holds a `BigInt`, see [BigInt Arithmetic](#bigint-arithmetic).

Before v5.5.0, the legacy engine, which also runs a statement that falls back to it under `auto`, joined a string to the running total as text or dropped it, depending on row order: `SUM` of `1`, `3` and `'2'` returned the string `'42'`, `AVG` of `1`, `'2'` and `3` returned `41`, and `TOTAL` skipped every string. `MEDIAN`, `MEAN`, `PROD` and `MAD` failed with a 500 error on a string that spells no number.

### Conversion

| Function                           | Description                                |
| ---------------------------------- | ------------------------------------------ |
| `CAST(expr AS datatype)`           | Converts a value to the specified type.    |
| `CONVERT(datatype, expr[, style])` | Converts a value from one type to another. |

### String

| Function                      | Description                                             |
| ----------------------------- | ------------------------------------------------------- |
| `CONCAT(s1, s2, ...)`         | Joins strings together.                                 |
| `CONCAT_WS(sep, s1, s2, ...)` | Joins strings with a separator.                         |
| `INSTR(s1, s2)`               | Position of s2 within s1.                               |
| `LEN(s)`                      | Length of a string.                                     |
| `LOWER(s)`                    | Converts to lower-case.                                 |
| `UPPER(s)`                    | Converts to upper-case.                                 |
| `REPLACE(s, old, new)`        | Replaces all instances of old with new.                 |
| `SUBSTRING(s, pos, len)`      | Extracts a substring.                                   |
| `TRIM([chars FROM] s)`        | Removes leading and trailing spaces or specified chars. |
| `REGEXP pattern`              | Matches a regular expression pattern.                   |
| `REGEXP_LIKE(col, pattern)`   | Matches a regular expression pattern (function form).   |

### Mathematical

| Function           | Description                             |
| ------------------ | --------------------------------------- |
| `ABS(expr)`        | Absolute value.                         |
| `CEIL(n)`          | Smallest integer ≥ n.                   |
| `FLOOR(n)`         | Largest integer ≤ n.                    |
| `EXP(n)`           | e to the power of n.                    |
| `ROUND(n, places)` | Rounds to the specified decimal places. |
| `SQRT(expr)`       | Square root.                            |
| `RANDOM(seed)`     | Pseudo-random number.                   |

### Logical

| Function                         | Description                                                                                                                                                                  |
| -------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `IF(cond, true_val, false_val)`  | Returns one of two values based on a condition.                                                                                                                              |
| `IIF(cond, true_val, false_val)` | Alias for IF.                                                                                                                                                                |
| `IFNULL(expr, alt)`              | Returns alt if expr is null.                                                                                                                                                 |
| `NULLIF(expr1, expr2)`           | Returns null if expr1 and expr2 are the same value, otherwise returns expr1. A `BigInt` and a number of the same value are the same value; a string is not read as a number. |

---

## Date & Time Functions

All SQL date operations use UTC internally. Dates are parsed as [ISO 8601](https://en.wikipedia.org/wiki/ISO_8601), then [RFC 2822](https://tools.ietf.org/html/rfc2822#section-3.3), then `new Date(string)`.

| Function                              | Returns                                                                                          |
| ------------------------------------- | ------------------------------------------------------------------------------------------------ |
| `CURRENT_DATE()`                      | Current date as `YYYY-MM-DD`.                                                                    |
| `CURRENT_TIME()`                      | Current time as `HH:mm:ss.SSS`.                                                                  |
| `CURRENT_TIMESTAMP`                   | Current Unix timestamp in milliseconds.                                                          |
| `NOW()`                               | Current Unix timestamp in milliseconds.                                                          |
| `GETDATE()`                           | Current Unix timestamp in milliseconds.                                                          |
| `GET_SERVER_TIME()`                   | Current date/time in server's timezone as `YYYY-MM-DDTHH:mm:ss.SSSZZ`.                           |
| `DATE([date_string])`                 | Date formatted as `YYYY-MM-DDTHH:mm:ss.SSSZZ`.                                                   |
| `DATE_ADD(date, value, interval)`     | Adds time to a date; returns Unix ms.                                                            |
| `DATE_SUB(date, value, interval)`     | Subtracts time from a date; returns Unix ms.                                                     |
| `DATE_DIFF(date1, date2[, interval])` | Difference between two dates.                                                                    |
| `DATE_FORMAT(date, format)`           | Formats a date using [moment.js format strings](https://momentjs.com/docs/#/displaying/format/). |
| `EXTRACT(date, date_part)`            | Extracts a part (year, month, day, hour, minute, second, millisecond).                           |
| `OFFSET_UTC(date, offset)`            | Returns the date adjusted by offset minutes (or hours if < 16).                                  |
| `DAY(date)`                           | Day of the month.                                                                                |
| `DAYOFWEEK(date)`                     | Day of the week (0=Sunday … 6=Saturday).                                                         |
| `HOUR(datetime)`                      | Hour part (0–838).                                                                               |
| `MINUTE(datetime)`                    | Minute part (0–59).                                                                              |
| `MONTH(date)`                         | Month (1–12).                                                                                    |
| `SECOND(datetime)`                    | Seconds part (0–59).                                                                             |
| `YEAR(date)`                          | Year.                                                                                            |

`DATE_ADD` and `DATE_SUB` accept these interval values:

| Key          | Shorthand |
| ------------ | --------- |
| years        | y         |
| quarters     | Q         |
| months       | M         |
| weeks        | w         |
| days         | d         |
| hours        | h         |
| minutes      | m         |
| seconds      | s         |
| milliseconds | ms        |

---

## JSON Search

`SEARCH_JSON(expression, attribute)` queries nested JSON data that is not indexed by Harper. It uses the [JSONata](https://docs.jsonata.org/overview.html) library and works in both SELECT and WHERE clauses.

```sql
-- Find records where the name array contains "Harper"
SELECT * FROM dev.dog
WHERE SEARCH_JSON('"Harper" in *', name)
```

```sql
-- Select and filter nested JSON in one query
SELECT m.title,
    SEARCH_JSON($[name in ["Actor A", "Actor B"]].{"actor": name}, c.`cast`) AS cast
FROM movies.credits c
INNER JOIN movies.movie m ON c.movie_id = m.id
WHERE SEARCH_JSON($count($[name in ["Actor A", "Actor B"]]), c.`cast`) >= 2
```

---

## Geospatial Functions

Geospatial data must be stored using the [GeoJSON standard](https://geojson.org/) in a single column. All coordinates are in `[longitude, latitude]` format.

| Function                                     | Description                                                        |
| -------------------------------------------- | ------------------------------------------------------------------ |
| `geoArea(geoJSON)`                           | Area of features in square meters.                                 |
| `geoLength(geoJSON[, units])`                | Length in km (default), or degrees/radians/miles.                  |
| `geoDistance(point1, point2[, units])`       | Distance between two points.                                       |
| `geoNear(point1, point2, distance[, units])` | Returns boolean: true if points are within the specified distance. |
| `geoContains(geo1, geo2)`                    | Returns boolean: true if geo2 is completely contained by geo1.     |
| `geoDifference(polygon1, polygon2)`          | Returns a new polygon with polygon2 clipped from polygon1.         |
| `geoEqual(geo1, geo2)`                       | Returns boolean: true if two GeoJSON features are identical.       |
| `geoCrosses(geo1, geo2)`                     | Returns boolean: true if the geometries cross each other.          |
| `geoConvert(coordinates, geo_type[, props])` | Converts coordinates into a GeoJSON of the specified type.         |

`units` options: `'degrees'`, `'radians'`, `'miles'`, `'kilometers'` (default).

`geo_type` options for `geoConvert`: `'point'`, `'lineString'`, `'multiLineString'`, `'multiPoint'`, `'multiPolygon'`, `'polygon'`.

---

## Logical Operators

| Keyword   | Description                                                                                                                      |
| --------- | -------------------------------------------------------------------------------------------------------------------------------- |
| `BETWEEN` | Returns values within a given range (inclusive).                                                                                 |
| `IN`      | Specifies multiple values in a WHERE clause.                                                                                     |
| `LIKE`    | Matches a string against a pattern. Case sensitivity depends on the engine; see [LIKE Pattern Matching](#like-pattern-matching). |

---

## LIKE Pattern Matching

`value LIKE pattern` is true when the whole value matches the pattern, and `NOT LIKE` negates it. The value is matched as a string. For example, numeric `105` matches `%05%` and `1%`, but not `0105` or `05%`. Null and omitted values do not match. The pattern can contain these elements:

| Pattern element            | Matches                                                                                                                                 |
| -------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| `%`                        | Any run of characters, including none, and including line breaks (`\n`, `\r`, U+2028, U+2029).                                          |
| `_`                        | Exactly one character, including a line break (`\n`, `\r`, U+2028, U+2029). <VersionBadge type="changed" version="v5.4.0" />            |
| `[abc]`, `[a-z]`, `[^abc]` | Legacy engine only: one character in the set or range, or with `^`, one character not in it. See the list below.                        |
| Any other character        | Itself. `*`, `\`, `^`, `$`, `.`, `?` and `+` have no special meaning on either engine. <VersionBadge type="changed" version="v5.4.0" /> |

`_` matches one UTF-16 code unit, so a character outside the Basic Multilingual Plane, such as most emoji, takes two: `__`. Before v5.4.0, `_` did not match line breaks on either engine, and `%` did not match line breaks on the new engine.

```sql
SELECT * FROM dev.dog WHERE dog_name LIKE 'Pen%'    -- starts with "Pen"
SELECT * FROM dev.dog WHERE dog_name LIKE '%y'      -- ends with "y"
SELECT * FROM dev.dog WHERE dog_name LIKE '_ack'    -- "Jack", "Mack", ...
```

### Matching `%` and `_` Literally With ESCAPE

<VersionBadge type="changed" version="v5.4.0" /> Add `ESCAPE 'c'` to name an escape character. In the pattern, the escape character makes the character after it literal, and writing it twice matches the escape character itself:

```sql
SELECT * FROM dev.addr WHERE ip LIKE 't0!%' ESCAPE '!'          -- exactly "t0%"
SELECT * FROM dev.product WHERE label LIKE '50!%%' ESCAPE '!'   -- starts with "50%"
SELECT * FROM dev.addr WHERE ip LIKE 't0!!%' ESCAPE '!'         -- starts with "t0!"
```

Without `ESCAPE`, a pattern has no escape character: `ip LIKE 't0!%'` matches `t0!` followed by anything. `ESCAPE` works in `SELECT`, `UPDATE` and `DELETE`, on both engines.

These are rejected with a 400 error, and no rows are changed:

- A pattern that ends in the escape character, such as `'t0!' ESCAPE '!'`.
- An `ESCAPE` value that is empty (`''`) or longer than one character (`'!!'`, or a character such as an emoji that takes two UTF-16 code units).
- An `ESCAPE` value that is not a string, such as `ESCAPE 1`.

The new engine checks a literal pattern before any row is read (including under `auto`, unless the statement falls back earlier on an unsupported clause such as `RIGHT JOIN`). When the legacy engine checks a pattern, or when the pattern comes from an expression rather than a string literal, it is checked when a row is tested against it, so a statement that tests no rows does not fail.

Before v5.4.0, `ESCAPE` was ignored, so `ip LIKE 't0!%' ESCAPE '!'` matched every value starting with `t0!`, and an `UPDATE` or `DELETE` using it changed those rows.

### Case Sensitivity Depends on the Engine

| Engine that runs the statement                                                                          | `LIKE` is                                     |
| ------------------------------------------------------------------------------------------------------- | --------------------------------------------- |
| New engine: `sql.engine: new`, and statements that `auto` runs on the new engine                        | Case-sensitive: `'t0%'` does not match `T0b`. |
| Legacy engine: `sql.engine: legacy`, and statements that `auto` [falls back](#the-fallback-contract) on | Case-insensitive: `'t0%'` matches `T0b`.      |

Under the default `sql.engine: auto`, the same pattern can be either, and the whole statement decides which. For example, with declared scalar `String` columns `ip` (indexed) and `note` (not indexed):

- `ip LIKE 't0%'` is a prefix pattern on an indexed attribute, so the new engine serves it from the index, and it is case-sensitive.
- `ip LIKE '%T0B'` is not a prefix pattern, so the index can't drive it. `auto` runs it on the legacy engine, and it matches `T0b`.
- `note LIKE 't0%'` alone has no index to drive it, so `auto` runs it on the legacy engine, and it is case-insensitive.
- `note LIKE 't0%'` is case-sensitive when something else keeps the statement on the new engine: an indexed condition joined with `AND`, an `ORDER BY` on the primary key, or `sql.allowFullScan: true`.

This applies to `UPDATE` and `DELETE` as well: adding an index on the declared `String` column `note` moves `DELETE FROM dev.addr WHERE note LIKE 't0%'` to the new engine, and it stops deleting `T0b`. With `logging.level` set to `info`, a statement that falls back is logged, which tells you which engine ran it (see [The fallback contract](#the-fallback-contract)).

To match regardless of case on both engines, lower-case both the value and the pattern: `LOWER(note) LIKE 't0%'` (write the pattern in lower case, or lower-case a user-supplied pattern before sending it). `LOWER()` uses JavaScript's lower-casing, which treats a few non-ASCII characters differently from the legacy engine's case-insensitive matching. The index can't serve an expression, so combine it with an indexed condition using `AND`. Otherwise the statement scans the whole table, or is rejected with a 400 error under `sql.engine: new` with `sql.allowFullScan: false`. To keep a case-insensitive prefix search on the index, store a lower-cased copy of the value in its own indexed attribute and query that.

### Character Classes on the Legacy Engine

The legacy engine also reads `[...]` in a pattern as a character class, matched without regard to case like the rest of the pattern:

- `[abc]` matches one of `a`, `b` or `c`.
- `[a-z]` matches one character in the range.
- `[^abc]` matches one character that is not in the set.
- A range written backwards, such as `[z-a]`, is rejected with a 400 error when a row is tested against it.
- A `[` with no closing `]` is a literal, as is an escaped `[` (such as `![` with `ESCAPE '!'`).

The new engine has no character classes: `[` and `]` match themselves. Under `auto`, a pattern such as `'[a]%'` is a class on the legacy engine and literal text on the new engine, so avoid `[` in patterns unless you know which engine runs the statement.

### Matching Cost

<VersionBadge type="changed" version="v5.4.0" /> Testing one value takes time at most proportional to the value's length times the pattern's length, for any mix of `%` and `_`. Before v5.4.0, a short pattern such as `'%_%_%_%_%_%_%_%_%_%_%_%_%_%_Z'` against a long value could block a thread. Both lengths still multiply, so a pattern thousands of characters long tested against values millions of characters long is slow. If users supply patterns, limit their length.

Each segment of a pattern (the text between `%` wildcards, or the whole pattern when it has no `%`) can be at most 10,000 characters long. Each literal character, `_` wildcard, escaped character (such as `!%` with `ESCAPE '!'`), or legacy `[...]` character class counts as one character toward that limit; a pattern can have multiple segments of up to 10,000 characters separated by `%`. A pattern with a segment longer than 10,000 characters is rejected with a 400 error:

```json
{
	"error": "SQL engine v2: LIKE pattern must not have more than 10000 characters between % wildcards"
}
```

When the legacy engine checks the pattern, the error message omits the `SQL engine v2: ` prefix (`{"error": "LIKE pattern must not have more than 10000 characters between % wildcards"}`).

On the legacy engine, a pattern with more than 64 `_` wildcards across segments that also contain literal characters or `[...]` classes is also rejected with a 400 error in the rare case that the pattern contains at least one code unit from every consecutive two-code-unit pair in the reserved Unicode noncharacter ranges (`U+FDD0` to `U+FDEF`, `U+FFFE` to `U+FFFF`) and Private Use Area (`U+E000` to `U+F8FF`, about 3,200 pairs in all):

```json
{
	"error": "LIKE pattern with more than 64 _ names too many private-use characters"
}
```

The total cost of a `LIKE` is still the number of rows it tests. On an indexed scalar `String` attribute, the index serves a prefix pattern, which is literal text followed by one `%` (`'abc%'`, or `'50!%%' ESCAPE '!'` for values starting with `50%`), and a pattern with no wildcards, which is an equality test. On other attribute types, including `ID`, untyped, `Any`, and list columns, every `LIKE` uses the stringified value as a row filter. Lists match their comma-joined text rather than individual elements: `['news', 'sports']` matches `news,sports` and `%s,sp%`, but not `sports%`. A `Date` is stringified with JavaScript's `Date#toString()`, which depends on the server's time zone, so use a range to filter dates. With the default `sql.allowFullScan: false` and no other index driver, standalone `LIKE` queries on those columns use case-insensitive legacy fallback under `auto`, including `UPDATE` and `DELETE` (so values differing only in case can also match); under `new` they need another index driver or `sql.allowFullScan: true`. Any other `LIKE` filters the rows that the rest of the query selects, so with no indexed condition it tests every row in the table. Whether such a statement falls back to the legacy engine, scans on the new engine, or is rejected with a 400 error depends on `sql.engine`, `sql.allowFullScan` and the rest of the statement; see [The fallback contract](#the-fallback-contract) and [Query Performance](#query-performance).

---

## Reserved Words

If a database, table, attribute, or column-alias name conflicts with a reserved word, wrap it in backticks or brackets. This applies to `AS` aliases too: an unquoted reserved word such as `AS total` fails to parse — quote it, as in the last example below.

```sql
SELECT * FROM data.`ASSERT`
SELECT * FROM data.[ASSERT]
SELECT SUM(qty) AS `total` FROM data.dog
```

<details>
<summary>Full reserved word list</summary>

ABSOLUTE, ACTION, ADD, AGGR, ALL, ALTER, AND, ANTI, ANY, APPLY, ARRAY, AS, ASSERT, ASC, ATTACH, AUTOINCREMENT, AUTO_INCREMENT, AVG, BEGIN, BETWEEN, BREAK, BY, CALL, CASE, CAST, CHECK, CLASS, CLOSE, COLLATE, COLUMN, COLUMNS, COMMIT, CONSTRAINT, CONTENT, CONTINUE, CONVERT, CORRESPONDING, COUNT, CREATE, CROSS, CUBE, CURRENT_TIMESTAMP, CURSOR, DATABASE, DECLARE, DEFAULT, DELETE, DELETED, DESC, DETACH, DISTINCT, DOUBLEPRECISION, DROP, ECHO, EDGE, END, ENUM, ELSE, EXCEPT, EXISTS, EXPLAIN, FALSE, FETCH, FIRST, FOREIGN, FROM, GO, GRAPH, GROUP, GROUPING, HAVING, HDB_HASH, HELP, IF, IDENTITY, IS, IN, INDEX, INNER, INSERT, INSERTED, INTERSECT, INTO, JOIN, KEY, LAST, LET, LEFT, LIKE, LIMIT, LOOP, MATCHED, MATRIX, MAX, MERGE, MIN, MINUS, MODIFY, NATURAL, NEXT, NEW, NOCASE, NO, NOT, NULL, OFF, ON, ONLY, OFFSET, OPEN, OPTION, OR, ORDER, OUTER, OVER, PATH, PARTITION, PERCENT, PLAN, PRIMARY, PRINT, PRIOR, QUERY, READ, RECORDSET, REDUCE, REFERENCES, RELATIVE, REPLACE, REMOVE, RENAME, REQUIRE, RESTORE, RETURN, RETURNS, RIGHT, ROLLBACK, ROLLUP, ROW, SCHEMA, SCHEMAS, SEARCH, SELECT, SEMI, SET, SETS, SHOW, SOME, SOURCE, STRATEGY, STORE, SYSTEM, SUM, TABLE, TABLES, TARGET, TEMP, TEMPORARY, TEXTSTRING, THEN, TIMEOUT, TO, TOP, TOTAL, TRAN, TRANSACTION, TRIGGER, TRUE, TRUNCATE, UNION, UNIQUE, UPDATE, USE, USING, VALUE, VERTEX, VIEW, WHEN, WHERE, WHILE, WITH, WORK

</details>
