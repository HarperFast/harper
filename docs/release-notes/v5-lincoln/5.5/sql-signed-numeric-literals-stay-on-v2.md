---
section: SQL
---

### Signed Numeric Literals Run on the Default SQL Engine

Signed numeric literals such as `-5` and `+3` now fold during SQL v2 normalization instead of triggering a fallback to the legacy engine. Statements with signed bounds in `WHERE`, `IN`, `NOT IN`, `BETWEEN`, `UPDATE SET`, and `INSERT VALUES` now stay on SQL engine v2 under `sql.engine: auto` and succeed under `sql.engine: new`; unary signs on non-literal operands such as `-column` still fall back.

Under `sql.engine: auto`, statements that mixed an indexed column with a signed literal and a `BigInt` predicate (such as `DELETE FROM t WHERE category = 'a' AND balance NOT IN (-100, 9)`) previously fell back to the legacy engine, whose strict comparisons never match a `BigInt` and could delete rows the `NOT IN` list meant to keep. Applications that ran such `UPDATE` or `DELETE` statements on `BigInt` columns should check affected data.

Because statements containing signed literals now run on SQL engine v2 under `auto`, they follow v2 semantics — including case-sensitive `LIKE`, returning a 400 error for a sole fractional bound on an indexed `BigInt` column (such as `WHERE bigIndexed < -9.5`), and labeling unaliased non-aggregate `SELECT` expressions as `expr` (so multiple unaliased expressions overwrite each other under that key unless aliased).

`GROUP BY`, `HAVING`, and `ORDER BY` clauses that reference a non-identity `SELECT` alias — with or without signed literals — now fall back to the legacy engine under `auto` and return a 400 error under `new`, rather than sorting, filtering, or grouping on an unresolved value. See [BigInt Values](/reference/v5/operations-api/sql#bigint-values) and [The Fallback Contract](/reference/v5/operations-api/sql#the-fallback-contract).
