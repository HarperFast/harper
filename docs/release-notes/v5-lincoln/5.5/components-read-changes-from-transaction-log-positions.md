---
section: 'Subscriptions'
---

### Components Read Changes From Transaction-Log Positions

On RocksDB databases, a component can name each change by its place in a transaction log and read on from there: `subscribe({ logPositions: true })` tags each live event with its log and position, `Table.getLogHeads()` returns where every log ends, and `Table.readLogEvents()` returns a table's or a record's changes after given positions. A position the node can no longer read from is refused with a `LogPositionUnusableError` instead of being replaced by a read by timestamp. This is what a proxy that holds client connections, such as Fastly Fanout or Pushpin, needs to fill a client's gap. A position is checked by its transaction's timestamp, so after a machine crash that rewrote the end of a log a stale position can still be accepted; see the reference for the limits. See [Reading from transaction-log positions](/reference/v5/resources/resource-api#reading-from-transaction-log-positions) ([harper#4516](https://github.com/HarperFast/harper/issues/4516)).
