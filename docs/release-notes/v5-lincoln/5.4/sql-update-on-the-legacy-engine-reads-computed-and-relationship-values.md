---
section: 'SQL'
---

### SQL UPDATE on the Legacy Engine Reads Computed and Relationship Values

An `UPDATE` that the legacy SQL engine runs now writes the `@computed` values its `SET` expressions read. Before, `SET label = tag` stored `NULL`, `SET label = CONCAT(label, '-', tag)` stored the text without the value, and the statement returned 200. Under the default `sql.engine: auto` that affected every `UPDATE` the new engine hands to the legacy one: no index-driving condition, `CONCAT`, `CASE` or `->`. A super user's `SET` can also read a `@relationship` attribute and follow it (`SET label = account->name`). For any other role a relationship stays unset in a legacy `SET`, as before. See [Update](/reference/v5/operations-api/sql#update).

**Upgrade impact:**

- Rows such a statement updated before this release hold `NULL` or shortened text where the value was read. The upgrade does not repair them; correct them with a new statement.
- A legacy `SET` that reads a value which is not available when the statement runs now fails and writes no row, where it stored `NULL`. A relationship the expression reads whose related records are still loading fails with a 503 error, and running the statement again can succeed. Any other value that is still loading, such as a `@computed` attribute whose resolver returns a promise, fails with a 500 error, as does an expression that reads a `@computed` attribute resolved by a `setComputedAttribute` function when the thread running the statement has not loaded the application that registers it. A `@computed(from: ...)` expression is evaluated on every thread. A related record assigned whole (`SET payload = account`) is stored as it serializes on that thread, without an attribute the thread cannot resolve. A statement the new engine runs is unchanged: it still stores `NULL` for a `@computed` attribute whose resolver the thread has not loaded.
