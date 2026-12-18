---
section: 'SQL'
---

### ILIKE Ignores Case on the New SQL Engine

`ILIKE`, `NOT ILIKE`, `~~*` and `!~~*` now match regardless of case on the new SQL engine, as they already did on the legacy engine, in `SELECT`, `UPDATE` and `DELETE`. Before, the new engine matched them case-sensitively, like `LIKE`. Under the default `sql.engine: auto`, the same statement could match different rows depending on which engine ran it: `DELETE FROM t WHERE name NOT ILIKE 'keep%'` on the new engine deleted `KEEP-1`. `LIKE` matching is unchanged on each engine. See [Case-Insensitive Matching With ILIKE](/reference/v5/operations-api/sql#case-insensitive-matching-with-ilike).

**Upgrade impact:** in an `UPDATE` or `DELETE` that runs on the new engine, `ILIKE` now also changes the rows that match the pattern only when case is ignored, and `NOT ILIKE` no longer changes them. On the new engine, `ILIKE` no longer uses an index, which it did case-sensitively before: a statement whose only indexed condition was an `ILIKE`, and that has no `ORDER BY` on the primary key, now runs on the legacy engine under `auto`, where a `LIKE` in the same statement also ignores case, and fails with a 400 error under `sql.engine: new` unless `sql.allowFullScan` is `true`. Add an indexed condition with `AND` to keep it on the new engine. On the legacy engine, a selected `ILIKE` expression with no alias, as in `SELECT 'ABC' ILIKE 'abc'`, is now returned under its own text, `'ABC' ILIKE 'abc'`, where it was `'ABC' LIKE 'abc'`; give it an alias with `AS` to keep a fixed name. In a cluster, run such statements once every node is upgraded, since a node not yet upgraded still matches case-sensitively.
