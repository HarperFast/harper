---
section: 'Storage'
---

### Sealing a Table Applies When Its Schema Loads

Adding `@sealed` to an existing table, or declaring `@table(sealed: false)`, now takes effect on the thread that declares it as soon as the schema loads, and on other threads when they next refresh the table. Before, the running table kept its old setting until it was next loaded from disk, so a deploy that sealed a table kept accepting undeclared properties until a second restart. `@table(audit: false)` on an existing table still takes effect only the next time the table is loaded from disk, because open subscriptions read their events from the transaction log. `@table(sealed:)` now accepts only `true` or `false` (or the strings `"true"` and `"false"`) and treats `null` as not given; any other value fails the schema load with a 400. See [`@sealed`](/reference/v5/database/schema#sealed) and [Enabling the Transaction Log Per Table](/reference/v5/database/transaction#enabling-the-transaction-log-per-table) ([harper#2564](https://github.com/HarperFast/harper/pull/2564)).
