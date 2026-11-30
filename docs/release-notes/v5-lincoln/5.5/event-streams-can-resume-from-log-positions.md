---
section: 'REST'
---

### Event Streams Can Resume From Log Positions Only

An application can set `eventStreamResume: position` under `rest` to have its tables' Server-Sent Events streams resume from log positions instead of checkpoint tokens. Every change event then carries its log position as its `id` from the first event on, the stream sends no `harper-checkpoint` events, and a reconnect can resume on any node of the cluster, which refuses it with `410` when it does not hold the history after the position. In exchange, a resume skips a write that committed, or arrived by replication, with an earlier log position while the client was away. The default, `checkpoint`, is unchanged. See [Resuming From Log Positions Only](/reference/v5/rest/server-sent-events#resuming-from-log-positions-only) ([harper#4676](https://github.com/HarperFast/harper/issues/4676)).
