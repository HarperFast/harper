---
section: SQL
---

### Indexed Columns Read Quoted Values as SQL Does

A condition on an indexed column with a quoted value now selects the rows the same condition selects on an unindexed column. The index used to read a literal as a REST URL value, so on the default SQL engine `UPDATE` and `DELETE` could change the wrong rows: `DELETE ... WHERE count = 'null'` on an indexed `Int` deleted the rows with no value, `count = '$a'` matched `10`, and on a column with no declared type `tag = '123'` spared the string `'123'`. Joins on an indexed column now pair the rows a join on an unindexed column pairs, so a quoted number no longer joins to a number. A range on an indexed `Date` column against text that is no date, such as `created < 'null'`, is now a 400 error. See [Quoted Values on Indexed Columns](/reference/v5/operations-api/sql#quoted-values-on-indexed-columns).
