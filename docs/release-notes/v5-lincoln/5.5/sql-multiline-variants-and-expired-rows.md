---
section: SQL
---

### Multi-Line SQL Statements and Legacy Reads Over Expired-But-Unswept Rows No Longer Return 500

SQL statement classification now reads the parsed AST node instead of splitting raw SQL text on ASCII spaces. Statements whose opening keyword is followed by a newline or tab (`SELECT\n...`, `UPDATE\t...`), statements with a leading SQL comment, and parenthesized `(SELECT ...)` statements now succeed instead of returning an HTTP 500 `unsupported SQL type` error across all `sql.engine` modes. Multi-line `search_operation.sql` export queries are no longer refused with a 400 non-SELECT error. `REPLACE INTO ... VALUES (...)` now returns the same 400 error as `INSERT OR REPLACE` instead of a 500, while `EXPLAIN` remains rejected.

Legacy SQL reads (under `sql.engine: legacy` or `auto` fallback such as `RIGHT JOIN`) that fetch columns outside their `WHERE`, `JOIN`, and `ORDER BY` clauses no longer fail with a 500 when a row expires before cleanup or is deleted while the query runs; absent rows are omitted from the result instead. When an absent row is dropped from a `LIMIT` page, the query refills from the remaining candidates so the page is not shortened, and `OFFSET` queries on tables with expiration configured apply paging after absent rows are removed. Queries whose selected columns are all covered by `WHERE`, `JOIN`, or `ORDER BY` (and `OFFSET` prefixes on tables without configured expiration) follow existing scan visibility until cleanup runs.
