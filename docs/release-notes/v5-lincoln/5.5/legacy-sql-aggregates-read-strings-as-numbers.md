---
section: SQL
---

### Legacy SQL Aggregates Read a String as the Number It Spells

On the legacy SQL engine, which also runs a statement that falls back to it under `auto`, `SUM`, `AVG`, `TOTAL`, `MEDIAN`, `MEAN`, `PROD`, `MAD`, the `VAR` family and window `SUM` and `AVG` now read a string as the number it spells, as the new engine does: `SUM` of `1`, `'2'` and `3` is `6`. A string that spells no number, such as `'N/A'`, is skipped and not counted. See [Aggregate](/reference/v5/operations-api/sql#aggregate).

Before, the result depended on row order: `SUM` of `1`, `3` and `'2'` returned the string `'42'`, `AVG` of `1`, `'2'` and `3` returned `41`, and `TOTAL` skipped every string. `MEDIAN`, `MEAN`, `PROD` and `MAD` failed with a 500 error on a string such as `'N/A'`.

**Upgrade impact:** a legacy statement that aggregates a column holding numeric strings now returns their numeric result, so its answer changes. Over a group holding only strings that spell no number, `SUM` and `AVG` return no value where `SUM` returned text, and `TOTAL` returns `0`.
