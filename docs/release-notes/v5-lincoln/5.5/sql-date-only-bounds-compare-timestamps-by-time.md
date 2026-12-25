---
section: SQL
---

### Date-Only Bounds Compare Timestamps by Time

On a column with no declared type, `<`, `<=`, `>`, `>=` and `BETWEEN` now read a quoted date (`'2025-01-01'`), or a date and time without a zone (`'2025-01-01 00:00:00'`), as a time in UTC when a `WHERE` condition on that table alone compares the column itself with it and the stored value is a number or date. Such a bound used to sort after every number. `create_table` without attributes declares `__createdtime__` and `__updatedtime__` with no type, so on the default SQL engine `DELETE FROM data.t WHERE __createdtime__ < '2025-01-01'` deleted every row of the table, including rows created later, and `__createdtime__ >= '2025-01-01'` selected none. Stored strings are still compared as text. A date that does not exist, such as `'2025-02-31'`, matches no number or date. A join's `ON`, the `WHERE` of a `LEFT JOIN`'s right side and `HAVING` still sort every number before a quoted date. A range from an unquoted number to a quoted value, such as `v BETWEEN 0 AND '20'` or `v >= 0 AND v <= '20'`, no longer selects a string whose number is below it, such as `'-5'`. See [Quoted Values on Indexed Columns](/reference/v5/operations-api/sql#quoted-values-on-indexed-columns).
