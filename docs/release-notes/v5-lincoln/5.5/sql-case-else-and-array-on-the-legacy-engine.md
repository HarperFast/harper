---
section: SQL
---

### `CASE ... ELSE`, Multi-Branch `CASE` and `ARRAY[...]` on the Legacy Engine

The legacy SQL engine, which also runs every `CASE` and `ARRAY[...]` statement under the default `sql.engine: auto`, now evaluates the whole expression:

- `CASE ... ELSE ... END` applies its `ELSE` branch. Before, the `ELSE` was dropped and the request still returned 200: a `SELECT` left the column out of rows no `WHEN` matched, an `UPDATE` stored null in them, and a `WHERE` comparing the result matched nothing.
- A `CASE` with more than one `WHEN`, and an `ARRAY[...]` with elements, run. Before, they returned a 400 error.
- A column that is an unaliased `CASE` with an `ELSE` is named by the whole expression, `ELSE` included.

SQL comments are also read as the rest of the parser reads them. A string literal that holds `/* ... */` or `--` after three or more backslashes and a quote (`'a\\\'/*x*/'`) keeps that text; before, it was removed as a comment, so an `INSERT` or `UPDATE` could store a shortened value. A comment inside `ARRAY[...]`, or after a bracketed name that ends in a backslash, is removed as elsewhere instead of failing the statement.

**Upgrade impact:** if you ran `UPDATE` or `DELETE` statements that use `CASE ... ELSE`, check the records they changed or left alone.
