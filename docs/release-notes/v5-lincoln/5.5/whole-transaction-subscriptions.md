---
section: 'Subscriptions'
---

### Subscriptions Can Deliver Whole Transactions

On RocksDB, a collection subscription with a `startTime` can set `wholeTransactions: true`. Its replay is a single batch that ends with a `{ type: 'replayed', through }` event, live transactions after it each end with `end_txn`, and every event before either signal belongs to a complete transaction, including a transaction the replay caught up with while it was still being delivered live. `through` is the replay's position. To also cover transactions that arrive later from another node with a lower `localTime`, subscribe again from a position before it, and make applying an event twice harmless. When Harper cannot deliver a transaction whole, because history was pruned, a log could not be read or the consumer failed, or when the user's access ends or its row rules change, the subscription ends with an error and sends nothing after it. Without the option, subscriptions behave as before. See [Whole transactions](/reference/v5/resources/resource-api#whole-transactions) ([harper#5427](https://github.com/HarperFast/harper/issues/5427)).
