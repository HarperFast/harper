---
section: SQL
---

### `MEDIAN`, `MEAN`, `MAD`, `PROD` and `MODE` Run on the Legacy Engine Again

A `SELECT` that called `MEDIAN`, `MEAN`, `MAD`, `PROD`, `MODE` or another aggregate Harper registers itself failed with `Circular reference` whenever the legacy SQL engine ran it. That is every such statement under `sql.engine: legacy`, and under the default `auto` engine each one the new engine [falls back on](/reference/v5/operations-api/sql#the-fallback-contract), such as `SELECT MEDIAN(price) FROM dev.dog` with no `WHERE` clause on an indexed attribute. These statements return their rows again.
