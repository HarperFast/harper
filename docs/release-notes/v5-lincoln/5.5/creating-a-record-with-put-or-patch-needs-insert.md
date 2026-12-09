---
section: 'Security'
---

### Creating a Record With PUT or PATCH Needs Insert Permission

A REST `PUT` or `PATCH` that creates its record now needs the role's `insert` permission on the table, and its attribute permissions for insert, as a `POST` does. One that changes an existing record still needs `update`, and a partial record an invalidation leaves in place, as it does for indexed attributes or a residency policy, counts as existing, even for a key that never held a record. `update` is also still checked on a table with a source for a record this node has not cached, and for an inherited `PUT` or `PATCH` on a table class that sets `static loadAsInstance = false`. Before, Harper checked such a request against `update` whether or not the record existed, so a role with `update` but not `insert` could create records this way, and a role with `insert` but not `update` could not. A role that has only `update` and creates records with `PUT` or `PATCH` on other tables needs `insert` added there. An array `PUT` to a table now also needs `update` for each record it replaces; before, `insert` alone let a role replace existing records that way. A role without both permissions gets a `409` when another request creates or deletes the record between its authorization and its write. See [PUT](/reference/v5/rest/overview#put).
