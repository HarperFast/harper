---
section: 'Replication'
---

### A Blob Nobody Is Receiving No Longer Holds a Full Copy

A node that was cut off while receiving a blob keeps a placeholder file for it and answers a peer that asks for that blob with `503`, so the peer retries. That answer used to continue after the node had stopped receiving the blob. A peer making a full copy from that node then never finished the copy: it logged `Copy-finalization watchdog` every few minutes, stayed out of service for that database, and kept a placeholder of its own that held the next peer the same way.

The node still answers `503`, and now adds that it is no longer receiving the blob. A peer making a full copy from that node skips the blob when the record was written on a different node that the peer also replicates from directly, and the record has no other blob (a small blob stored in the record itself, inside a `Map`, is not counted). It logs `Blob <id> for record <id> is unrecoverable at source <node>` once, moves on, and its copy of an unsharded database finishes. The record's blob stays missing on that peer until a full copy from the node the record was written on delivers the record again, or it is backfilled.

In every other case the peer still waits: when it is copying from the node the record was written on, when it has no direct connection to that node or that node was removed from the cluster or no longer sends it the database, when that node was added with a `start_time` or its configured route has a `startTime`, when the connection it is copying over also carries that node's records, when the database is sharded and the peer is one of the nodes that store the record, or when the record has more than one blob, because a later delivery of such a record does not replace a blob that is missing. That wait ends as before, when `replication.blobGapEscalationCycles` or `replication.blobGapEscalationMs` is reached, and the peer then logs that the table has a replication hole.

Both nodes need this version. A node on an earlier version that copies from an upgraded node waits as before.
