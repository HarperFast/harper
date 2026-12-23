---
section: 'SQL'
---

### SQL Constructs the New Engine Does Not Model Run on the Legacy Engine

Under the default `sql.engine: auto`, a statement that uses `DISTINCT ON`, `SELECT VALUE` (or `ROW`, `COLUMN`, `MATRIX`, `INDEX`, `RECORDSET`), a window function (`OVER`), `ORDER BY ... COLLATE NOCASE`, `ASC NULLS LAST` and the other `NULLS` forms that follow `ASC` or `DESC`, an `ORDER BY` column position, `MAX` or `MIN` with more than one argument, `UNION`, `EXCEPT` or `INTERSECT`, `EXISTS`, or a JavaScript or JSON object expression now runs on the legacy engine and returns what it returns. Before, the new engine ran the statement without the construct: `DISTINCT ON`, `OVER`, `COLLATE NOCASE` and `ORDER BY 2` returned the wrong rows, `SELECT VALUE` returned objects instead of values, and `DELETE FROM t WHERE id = 1 AND EXISTS (SELECT ...)` deleted the record whether or not the subquery matched. Under `sql.engine: new` these statements are rejected with a 400 error. `SELECT ... INTO`, `PIVOT` and `UNPIVOT` are rejected with a 400 error under `auto` too: the legacy engine runs a statement's text, which is written without those clauses, so a fallback would return the plain rows and skip the write (`sql.engine: legacy` still does). See [The fallback contract](/reference/v5/operations-api/sql#the-fallback-contract).

The legacy engine decides the result. It fails an `UPDATE` or `DELETE` whose predicate holds a sub-`SELECT` or `EXISTS`, which now changes nothing, and any `SELECT` or `WHERE` clause holding a JavaScript expression (a bare JavaScript expression in `INSERT VALUES` or `UPDATE SET` is still stored as text), and it does not apply `NULLS FIRST` or `NULLS LAST` (a null sorts where plain `ASC` or `DESC` puts it).

A role that cannot read a column can no longer use it in `DISTINCT ON`: the statement is refused with a 403, on every engine, because the column decides how many rows come back.

**Upgrade impact:** if you ran `UPDATE` or `DELETE` statements with `EXISTS` or a JavaScript predicate as a super user, check the records they changed. A `SELECT ... INTO`, `PIVOT` or `UNPIVOT` that returned the plain rows now returns a 400 error under `auto` and `new`.
