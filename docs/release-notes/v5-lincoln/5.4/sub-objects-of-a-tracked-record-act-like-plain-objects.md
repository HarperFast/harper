---
section: 'Resource API'
---

### Sub-Objects of a Tracked Record Act Like Plain Objects

On a record returned by `update()`, spreading a sub-object or listing its keys returned nothing, so `record.details = { ...record.details, note }` saved only `note` and dropped every other property. Spread, `Object.keys()`, `Object.entries()`, `Object.assign()`, `Object.hasOwn()`, `in` and `delete` now act on the sub-object's stored properties, and `delete record.details.draft` removes the property from the stored record. Reading or listing still saves nothing.

Two operations that silently did the wrong thing now throw: `structuredClone(record.details)` returned an empty object and now throws a `DataCloneError`, and `Object.freeze(record.details)` had no effect and now throws a `TypeError`. A stored property now also hides a sub-object method of the same name, such as `set`. See [What a tracked record writes](/reference/v5/resources/resource-api#what-a-tracked-record-writes).
