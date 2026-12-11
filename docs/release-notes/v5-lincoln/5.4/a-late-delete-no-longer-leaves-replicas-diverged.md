---
section: Replication
---

### A Delete That Arrives Late No Longer Leaves Replicas Diverged

When one node deleted a record and another node patched or incremented it a moment later, a node that received the patch first ignored the delete. That node kept the record's fields from before the delete, the blob they referenced and their index entries, while the other nodes held only what the patch wrote. On a RocksDB table with an audit log, the late delete now removes what came before it and keeps the newer patches, so every node ends with the same record.

The delete is still ignored, as before, in these cases:

- The database uses the LMDB storage engine.
- The audit history newer than the delete is no longer complete, for example below the audit retention window, or after about 1,000 newer writes to the record.
- The table is sharded (`@sharded`), or the record is placed on a subset of nodes by `setResidency`, `setResidencyById` or `replicateTo`.
- The record's primary key is an array (a composite key).
- The record has been invalidated (`invalidate`) and not yet written or reloaded in full.
- The delete arrives as part of a database copy from another node.

Two generated values can still differ between nodes. A created time (`@createdTime`) comes from the oldest patch a node holds when the delete has been applied, so a node that receives a still older patch afterwards keeps the later time. And the rebuilt record does not inherit a deadline from the deleted record's `@expiresAt` field: where the patch's writer sent a deadline taken from that field, a node that applied the patch after the delete keeps it, so the two nodes can expire the record at different times. The same can happen where the deleted record's writer set a deadline that differs from its `@expiresAt` field: a node that received that write and the delete after a newer patch keeps the deadline.

A patch with an `add` increment to a deleted or missing record could also store the increment instruction itself in place of a number on a table class with `loadAsInstance = false`, and the next increment replaced it. The increment now starts from an empty record, on both storage engines.

Records that diverged before this release are not repaired by it. Restore an affected record with a full `PUT`, or replace the node's database with a copy from a node known to hold the right data. Every node needs this release for a late delete to reconcile on it: a node on an older version still ignores the delete.
