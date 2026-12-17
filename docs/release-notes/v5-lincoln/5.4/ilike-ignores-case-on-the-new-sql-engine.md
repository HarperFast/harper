---
section: 'SQL'
---

### ILIKE Ignores Case on the New SQL Engine

`ILIKE`, `NOT ILIKE`, `~~*` and `!~~*` now match regardless of case on the new SQL engine, as they already did on the legacy engine, in `SELECT`, `UPDATE` and `DELETE`. Before, the new engine matched them case-sensitively, like `LIKE`. Under the default `sql.engine: auto`, the same statement could match different rows depending on which engine ran it: `DELETE FROM t WHERE name NOT ILIKE 'keep%'` on the new engine deleted `KEEP-1`. A prefix or exact `ILIKE` on an indexed `String` column still uses the index. `LIKE` is unchanged. See [Case-Insensitive Matching With ILIKE](/reference/v5/operations-api/sql#case-insensitive-matching-with-ilike).

**Upgrade impact:** an `ILIKE` or `NOT ILIKE` in an `UPDATE` or `DELETE` that runs on the new engine now changes the rows that differ from the pattern only in case, and no longer changes the rows that do. In a cluster, run such statements once every node is upgraded, since a node not yet upgraded still matches case-sensitively.
