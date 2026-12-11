---
section: 'Transactions'
---

### `create(record)` Without a Context Joins the Enclosing Transaction

Inside a `transaction()` callback, a table's `create(record)` called without a `context` now joins the callback's transaction, as `put`, `patch` and the other static methods already did, and runs with that context's user and authorization as they do. Before, it committed in a transaction of its own, so the record stayed when the callback failed. To keep a record that must outlive a failure, create it outside the callback.
