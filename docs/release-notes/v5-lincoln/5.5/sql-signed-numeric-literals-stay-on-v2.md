---
section: SQL
---

### Signed Numeric Literals Run on the Default SQL Engine

Signed numeric literals such as `-5` and `+3` now fold during SQL v2 normalization instead of triggering a fallback to the legacy engine. Statements with signed bounds in `WHERE`, `IN`, `NOT IN`, `BETWEEN`, `UPDATE SET`, and `INSERT VALUES` now stay on SQL engine v2 under `sql.engine: auto` and succeed under `sql.engine: new`; unary signs on non-literal operands such as `-column` still fall back.

Under `sql.engine: auto`, statements that mixed an indexed column with a signed literal and a `BigInt` predicate (such as `DELETE FROM t WHERE category = 'a' AND balance NOT IN (-100, 9)`) previously fell back to the legacy engine, whose strict comparisons never match a `BigInt` and could delete rows the `NOT IN` list meant to keep. Applications that ran such `UPDATE` or `DELETE` statements on `BigInt` columns should check affected data.

Because statements containing signed literals now run on SQL engine v2 under `auto`, they follow v2 semantics — including case-sensitive `LIKE`, returning a 400 error for a sole fractional bound on an indexed `BigInt` column (such as `WHERE bigIndexed < -9.5`), evaluating `BigInt` arithmetic to `NaN` in projections (including `BigInt` + `BigInt`, which returned an exact `BigInt` on legacy) and non-additive `UPDATE SET` expressions on untyped attributes, and labeling unaliased non-aggregate `SELECT` expressions as `expr` (so multiple unaliased expressions overwrite each other under that key unless aliased).

`ORDER BY` and `HAVING` clauses that reference an unqualified `SELECT` alias now resolve that alias on SQL engine v2 instead of sorting or filtering on an unresolved value; qualified names in `ORDER BY` and `HAVING` always refer to stored fields, so `SELECT` aliases must be written unqualified. `GROUP BY` on an undeclared `SELECT` alias is rejected on both engines rather than collapsing rows into a single group. See [BigInt Values](/reference/v5/operations-api/sql#bigint-values) and [The Fallback Contract](/reference/v5/operations-api/sql#the-fallback-contract).
