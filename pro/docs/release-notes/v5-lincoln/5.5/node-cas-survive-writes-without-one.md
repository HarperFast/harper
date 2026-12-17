---
section: 'Replication'
---

### Node CAs Survive Writes Without One

[Keep an hdb_nodes row's ca when a write without one replaces or patches it](https://github.com/HarperFast/harper/pull/5550) (ported from [harper-pro#1550](https://github.com/HarperFast/harper-pro/pull/1550)) fixes connections to a peer failing with "self-signed certificate in certificate chain" after a tool rewrote the peer's `hdb_nodes` row without its `ca` ([host-manager#419](https://github.com/HarperFast/host-manager/issues/419)). A write that leaves `ca` out, or sets it to `null`, now keeps the stored `ca` and `ca_info` on every node. See [Writing `hdb_nodes` Rows Directly](/reference/v5/replication/overview#writing-hdb_nodes-rows-directly).

**Upgrade impact:** leaving `ca` out or writing `ca: null` no longer clears a node's CA. Write `ca: ''` to clear it.
