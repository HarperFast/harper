---
section: 'Replication'
order: 45
---

### One Rule for Which Peers a Database Replicates To

Confirmed writes and `remove_node` now agree on which peers a node sends a database to:

- A job such as `csv_data_load` can confirm its writes. With `replication.confirmation` set, every such job failed.
- A confirmed write to a database left out of `replication.databases`, or on a node that only receives, is refused with `400` at once instead of waiting out `confirmationTimeout`.
- A peer configured only as a static route is counted once it has connected, and its acknowledgment is received. If that peer is down later, a confirmed write waits for it, as for any other peer.
- `remove_node` no longer refuses a node because it holds a local-only database. It does now wait for peers known only through a route, and such a removal needs `force: true`, since those peers cannot show that they receive every table.

See [Replication Control via REST Header](/reference/v5/replication/sharding#replication-control-via-rest-header), [Remove Node](/reference/v5/replication/clustering#remove-node) and [harper#5726](https://github.com/HarperFast/harper/issues/5726).
