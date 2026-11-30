---
section: Operations API
---

### The `delete` Operation Rejects Ids That Are Not Primary Keys

An item of `ids` or `hash_values` that was an object used to be read as a query, so `"ids": [{}]` deleted every record in the table and `"ids": [{ "conditions": [...] }]` deleted every match, with only delete permission on the table. Each item must now be a primary key value: a string, a number, or an array of key parts for a composite key. Any other item is a `400` and no record is deleted. This includes `{ "id": "k1" }`, which used to delete `k1`: send `"k1"` instead. See the [`delete` operation](/reference/v5/operations-api/operations#delete).
