---
section: 'Security'
---

### An Array PUT to a Table Needs Insert and Update Permission

A REST `PUT` to a table with an array body creates or replaces each record in the array, and now needs both the `insert` and `update` permissions on the table, as the `put` and `upsert` operations do. Before, a role with `insert` but not `update` could replace existing records this way, and on a table class that sets `static loadAsInstance = false` a role with `update` but not `insert` could create them. A role that has only one of the two and sends array `PUT`s needs the other added. A table class with its own `allowCreate` or `allowUpdate` is asked both, once each for the whole array. A `PUT` or `PATCH` to a single record is unchanged. See [PUT](/reference/v5/rest/overview#put).
