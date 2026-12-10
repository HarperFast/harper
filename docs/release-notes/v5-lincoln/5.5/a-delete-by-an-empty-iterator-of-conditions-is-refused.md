---
section: Querying
---

### A Delete by an Empty Iterator of Conditions Is Refused

`Table.delete(query)` reads conditions given as an iterator, a generator or another iterable that is not a `Set` once, and sets the query's `conditions` to the list read. When such a source, or a `Set`, yields no condition, as an iterator already read does, the delete is now a `400` and no record is deleted; before, it read as a delete with no conditions. A query with no conditions, or with `conditions: []`, still selects every record, up to its `limit`. A permission-checked delete on a resource with `loadAsInstance = false` also keeps the conditions of a target that is itself an array or a `Set` of them, or that inherits its `conditions`; before, it read as a delete with no conditions. See [`delete`](/reference/v5/resources/resource-api#deletetarget-requesttarget--id-context-promisevoid).
