---
section: 'REST'
---

### Event Streams Can Resume From Log Positions Only

Setting `eventStreamResume: position` under `rest` makes the Server-Sent Events streams of every table served on that REST route (on RocksDB, except in an application branch or a table not replicated whole to every node) resume from log positions instead of checkpoint tokens. Change events then carry their log position as their `id` from the first event on (the reference lists the few that carry none), the stream sends no `harper-checkpoint` events, and a reconnect can resume on any node of the cluster that receives every write to the table, which refuses it with `410` when it does not hold the history after the position (including history a copy skipped) and with `409` while it has not yet applied a drop and re-creation of the table. In exchange, a resume skips a write that committed, or arrived by replication, with an earlier log position while the client was away. The default, `checkpoint`, is unchanged. See [Resuming From Log Positions Only](/reference/v5/rest/server-sent-events#resuming-from-log-positions-only) ([harper#4676](https://github.com/HarperFast/harper/issues/4676)).
