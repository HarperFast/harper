---
section: SQL
---

### Multi-Line SQL Statements and Legacy Reads Over Expired-But-Unswept Rows No Longer Return 500

SQL statement classification now reads the parsed AST node instead of splitting raw SQL text on ASCII spaces. Statements whose opening keyword is followed by a newline or tab (`SELECT\n...`, `UPDATE\t...`), statements with a leading SQL comment, and parenthesized `(SELECT ...)` statements are now recognized as the statement they are, instead of returning an HTTP 500 `unsupported SQL type` error, across all `sql.engine` modes. Multi-line `search_operation.sql` export queries are no longer refused with a 400 non-SELECT error. `REPLACE INTO ... VALUES (...)` now returns the same 400 error as `INSERT OR REPLACE` instead of a 500, while `EXPLAIN` remains rejected.

Legacy SQL reads (under `sql.engine: legacy` or an `auto` fallback such as `RIGHT JOIN`) over a row that has expired but not yet been removed by cleanup, on a table with no source, no longer fail with a 500. They return the row, as search and the `new` engine already do, whatever the select list; the row disappears once the cleanup scan removes it. A row found deleted while the query reads its remaining columns is omitted, unless the query had already cut its LIMIT page, in which case it fails as before. A `search_operation.sql` export whose SELECT returns a scalar or object (`VALUE`, `INDEX`, `RECORDSET` modifiers) is refused with a 400 when queued, instead of failing inside the job.
