---
section: Operations API
---

### The `invalidate` Operation Refreshes Cached Records

The new [`invalidate` operation](/reference/v5/operations-api/operations#invalidate) invalidates cached records of a caching table by primary key, so the next read of each waits for the source. With `"refresh": true` it reloads the records from the source instead, and reads keep getting the cached copies until the reloaded ones are stored:

```json
{ "operation": "invalidate", "database": "dev", "table": "ProductCache", "ids": ["sku-1", "sku-2"], "refresh": true }
```

In place of `ids`, it also takes `conditions` in the form `search_by_conditions` takes, and acts on every cached record that matches them. The conditions are matched against the stored copies, without calling the source:

```json
{
	"operation": "invalidate",
	"database": "dev",
	"table": "ProductCache",
	"conditions": [{ "attribute": "category", "comparator": "equals", "value": "toys" }]
}
```
