---
section: SQL
---

### Exact BigInt Arithmetic, Math Functions and Aggregates in SQL

Arithmetic, math functions and numeric aggregates now compute a `BigInt` exactly, on both SQL engines. `+`, `-`, `*`, `/` and `%` with a `BigInt` operand are integer arithmetic, as in JavaScript (`/` truncates, so `7n / 2` is `3n`), and a fraction or a zero divisor beside a `BigInt` is a 400 error. `ABS` and `ROUND` return the exact `BigInt`, and so do `CEIL` and `FLOOR`, which the legacy engine runs. `SUM`, `AVG`, `PROD`, `MEDIAN` and `MAD`, and on the legacy engine `TOTAL` and the `VAR` family, compute a group holding a `BigInt` exactly and round once: a whole result is a `BigInt`, any other the nearest number (`AVG` of `1n` and `2n` is `1.5`). Every value of a group is read the same way, wherever its first `BigInt` comes, and a fraction is added or multiplied as a number, so it rounds as numbers do. See [BigInt Arithmetic](/reference/v5/operations-api/sql#bigint-arithmetic).

Before, the new engine returned `NaN` for `big + 1`, and its `ABS`, `ROUND` and aggregates rounded a `BigInt` beyond 2^53 and returned `null` from 2^1024. On the legacy engine (and under `auto` when a statement fell back to it), `UPDATE t SET big = big + 1`, arithmetic mixing a `BigInt` and a number, the math functions, and `SUM` over `0n` and another value or over a `NULL` beside a `BigInt` failed with a 500 error. `MEDIAN`, `PROD`, `MODE`, `MAD`, `MEAN`, `VAR` and the other named aggregates failed there for every value, and now run.

**Upgrade impact:** on the legacy engine, `AVG` of `BigInt` values no longer truncates, and `SET big = big + 0.5` is now a 400 error rather than a 500. On the new engine, `ABS`, `ROUND` or arithmetic on a `BigInt` now returns a `BigInt`, so writing that result to an `Int`, `Long` or `Float` column is a 400 error, as any `BigInt` a SQL statement writes there is.
