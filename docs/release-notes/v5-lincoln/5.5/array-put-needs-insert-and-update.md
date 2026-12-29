---
section: 'Security'
---

### An Array PUT to a Table Needs Insert and Update Permission

A REST `PUT` to a table with an array body creates or replaces each record in the array, and now needs both the `insert` and `update` permissions on the table, as the `put` and `upsert` operations do. Before, it needed only `insert`, so a role without `update` could replace existing records this way. A role that has `insert` but not `update` and sends array `PUT`s needs `update` added. A table class that overrides `allowCreate` is now also asked `allowUpdate`, once for the whole array, when `allowCreate` allows it; one that keeps the inherited `allowUpdate` then needs the role's `update`. Unchanged: a `PUT` or `PATCH` to a single record, table classes that set `static loadAsInstance = false`, which need `update`, and classes with their own static `put`. See [PUT](/reference/v5/rest/overview#put).
