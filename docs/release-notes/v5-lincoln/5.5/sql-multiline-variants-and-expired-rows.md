---
section: SQL
---

### Multi-Line SQL Statements and Legacy Reads Over Expired-But-Unswept Rows No Longer Return 500

SQL statement classification now reads the parsed AST node instead of splitting raw SQL text on ASCII spaces. Statements whose opening keyword is followed by a newline or tab (`SELECT\n...`, `UPDATE\t...`), statements with a leading SQL comment, parenthesized `(SELECT ...)`, and multi-line `search_operation.sql` export queries now succeed instead of returning an HTTP 500 `unsupported SQL type` error across all `sql.engine` modes. `REPLACE INTO ... VALUES (...)` now returns the same 400 error as `INSERT OR REPLACE` instead of a 500, while `EXPLAIN` remains rejected.

Legacy SQL multi-pass reads (under `sql.engine: legacy` or `auto` fallback such as `RIGHT JOIN`) now treat a `null` or `undefined` row returned by `getDataByHash` as absent instead of failing with a 500 `TypeError`. On tables with expiration configured, legacy `LIMIT`/`OFFSET` is deferred past the row-fetch pass so expired-but-unswept rows do not shorten result pages.
