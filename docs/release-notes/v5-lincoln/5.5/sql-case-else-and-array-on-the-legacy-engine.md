---
section: SQL
---

### `CASE ... ELSE`, Multi-Branch `CASE` and `ARRAY[...]` on the Legacy Engine

The legacy SQL engine, which also runs every `CASE` and `ARRAY[...]` statement under the default `sql.engine: auto`, now evaluates the whole expression:

- `CASE ... ELSE ... END` applies its `ELSE` branch. Before, the `ELSE` was dropped and the request still returned 200: a `SELECT` left the column out of rows no `WHEN` matched, an `UPDATE` stored null in them, and a `WHERE` comparing the result matched nothing.
- A `CASE` with more than one `WHEN`, and an `ARRAY[...]` with elements, run. Before, they returned a 400 error.
- `INSERT ... VALUES (ARRAY[...])` and `UPDATE ... SET column = ARRAY[...]` store the array of element values in a column other than the primary key. Before, the `INSERT` stored the parser's description of each element, such as `[{"value": 1}]`, and the `UPDATE` returned a 400 error.
- A JSON literal that holds an expression, such as the column in `UPDATE ... SET meta = {count: quantity}`, stores the expression's value. Before, it stored the parser's description of the expression. The whole literal is then evaluated as an expression: a backslash escape in one of its strings, such as `\\t`, is decoded, and a `NULL` member returns an error.
- A `WHERE` that compares a column with an `ARRAY[...]` is evaluated on each row.

SQL comments are also removed where the rest of the parser reads them. A string literal that holds `/* ... */` or `--` after three or more backslashes and a quote (`'a\\\'/*x*/'`) keeps that text; before, it was removed as a comment, so an `INSERT` or `UPDATE` could store a shortened value. A comment inside `ARRAY[...]`, or after a bracketed name that ends in a backslash, is removed as elsewhere instead of failing the statement. A `--` comment that ends the request with no line break after it no longer removes the character before it: `DELETE FROM dev.dog WHERE id = 12--old` ran as `WHERE id = 1`, on every SQL engine. A quote inside a backticked name (a column named `` `a"b` ``) no longer starts a string for comment removal: before, a later string literal holding `/*` could be cut as a comment, so an `UPDATE` could lose its `WHERE` and change every row. Comment markers inside a backticked name are now part of the name.

On the legacy engine, a string literal that holds a backticked column name (``'`name`'``) keeps its text. Before, it was replaced with an internal index such as `[1]`, so a `SELECT` returned a changed string and an `UPDATE` or `DELETE` compared against the wrong value.

**Upgrade impact:** if you ran `UPDATE` or `DELETE` statements that use `CASE ... ELSE`, or wrote an `ARRAY[...]` or a JSON literal holding an expression with `INSERT` or `UPDATE`, check the records they wrote, changed or left alone. Check the same for a statement that ended in a `--` comment written directly after a value or name. Check it also for statements that named a column with a quote in backticks, or compared against a string holding a backticked column name. A `SELECT` with no table returns an unaliased `CASE` under its expression text, which now includes the `ELSE` branch, so the result key changes; give the expression an alias to keep the key stable.
