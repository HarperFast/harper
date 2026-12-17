---
section: 'Replication'
---

### A Blob Nobody Is Receiving No Longer Holds a Full Copy

A node that was cut off while receiving a blob keeps a placeholder file for it and answers a peer that asks for that blob with `503`, so the peer retries. That answer used to continue after the node had stopped trying to receive the blob. A peer making a full copy from that node then never finished the copy: it logged `Copy-finalization watchdog` every few minutes, stayed out of service for that database, and kept a placeholder of its own that held the next peer the same way.

A node now answers `503` for a placeholder only while it is receiving that blob again from the node the record came from. Otherwise it reports the blob as never received. The peer logs `Blob <id> for record <id> is unrecoverable at source <node>` once, moves on, and its copy of an unsharded database finishes. The record's blob stays missing on that peer until it is backfilled from a node that holds it. The peer's `get_received_origin_floors` answer for the node the record was written on reports `hole: true`, so `remove_node` does not count the peer as holding that node's writes.

Both nodes need this version. A node on an earlier version that copies from an upgraded node still gets the `503` and waits as before.
