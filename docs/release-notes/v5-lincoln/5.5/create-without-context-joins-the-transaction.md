---
section: 'Transactions'
---

### `create(record)` Without a Context Joins the Enclosing Transaction

A table's `create(record)` called without a `context` now joins the enclosing transaction, as `put`, `patch` and the other static methods already did, and inherits that context and its user. This applies inside a `transaction()` callback and inside a resource's request handler. Before, it committed in a transaction of its own, so the record stayed when the callback or the request failed. To keep a record that must outlive a failure, create it in an independent transaction: `await transaction({}, () => Table.create(record))`.
