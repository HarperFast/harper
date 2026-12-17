---
section: 'SQL'
---

### ILIKE Ignores Case on the New SQL Engine

`ILIKE`, `NOT ILIKE`, `~~*` and `!~~*` now match regardless of case on the new SQL engine, as they already did on the legacy engine, in `SELECT`, `UPDATE` and `DELETE`. Before, the new engine matched them case-sensitively, like `LIKE`. Under the default `sql.engine: auto`, the same statement could match different rows depending on which engine ran it: `DELETE FROM t WHERE name NOT ILIKE 'keep%'` on the new engine deleted `KEEP-1`. A prefix or exact `ILIKE` on an indexed `String` column still uses the index. `LIKE` is unchanged. See [Case-Insensitive Matching With ILIKE](/reference/v5/operations-api/sql#case-insensitive-matching-with-ilike).

**Upgrade impact:** in an `UPDATE` or `DELETE` that runs on the new engine, `ILIKE` now also changes the rows that match the pattern only when case is ignored, and `NOT ILIKE` no longer changes them. An `OR` holding an `ILIKE` the index can't serve, such as a suffix or substring pattern with a letter, is now checked row by row, where `IN` compares loosely: `DELETE ... WHERE grp = 'g' AND (name ILIKE '%keep%' OR code IN (5, 6))` also deletes a row whose `code` is the string `'05'`. In a cluster, run such statements once every node is upgraded, since a node not yet upgraded still matches case-sensitively.
