---
section: 'Replication'
---

### A Blob Nobody Is Receiving No Longer Holds a Full Copy

A node that was cut off while receiving a blob keeps a placeholder file for it and answers a peer that asks for that blob with `503`, so the peer retries. That answer used to continue after the node had stopped receiving the blob. A peer making a full copy from that node then never finished the copy: it logged `Copy-finalization watchdog` every few minutes, stayed out of service for that database, and kept a placeholder of its own that held the next peer the same way.

A node now answers `503` for a placeholder only while it is receiving that blob again. Otherwise it reports the blob as never received. A peer that also replicates directly from the node the record was written on logs `Blob <id> for record <id> is unrecoverable at source <node>` once, moves on, and its copy of an unsharded database finishes. The record's blob stays missing on that peer until a full copy from that node delivers the record again, or it is backfilled.

A peer with no such direct connection still waits, because the node it is copying from may be its only source for that record. So does any peer when the record has more than one blob, because a later delivery of such a record does not replace a blob that is missing. That wait ends as before, when `replication.blobGapEscalationCycles` or `replication.blobGapEscalationMs` is reached, and the peer then logs that the table has a replication hole.

Both nodes need this version. A node on an earlier version that copies from an upgraded node waits as before.
