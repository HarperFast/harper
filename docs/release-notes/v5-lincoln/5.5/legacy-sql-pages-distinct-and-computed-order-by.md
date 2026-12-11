---
section: SQL
---

### Legacy SQL Pages DISTINCT and Computed ORDER BY Results Correctly

On the legacy engine (`sql.engine: legacy`, and `auto` when it [falls back](/reference/v5/operations-api/sql#the-fallback-contract)), `LIMIT` and `OFFSET` now take their page after `DISTINCT` and `DISTINCT ON` remove duplicates. Before, `SELECT DISTINCT tag FROM t ORDER BY tag LIMIT 2` returned one tag when the first two rows shared it.

`ORDER BY` a select alias, a function or an expression with `LIMIT` now sorts on that value before taking the page. Before, `SELECT id, score AS s FROM t ORDER BY s DESC LIMIT 2` returned the two lowest scores. A nested function alias, an expression such as `score * 2`, `-score` or `CASE`, and an alias that needs brackets (`[sort key]`) returned a 500 error. A select alias inside an `ORDER BY` expression, as in `ORDER BY s * 2`, now sorts on the select item it names, unless a table column has the same name, which wins. An aggregate in `ORDER BY` that the select list does not have returns a 400 error instead of a 500. In a `GROUP BY` query, one the select list has under an alias, which also returned a 500 error, now sorts. An aggregate inside a select expression, as in `SELECT ROUND(AVG(score)) FROM t LIMIT 1`, was computed over only the rows `LIMIT` kept and now covers every matching row.

To get the right page, these queries now read every column they use for every matching row before cutting it. `ORDER BY` on a plain column, or on an alias of one, still reads the other columns only for the rows on the page.
