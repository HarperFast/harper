---
section: Replication
---

### A Delete That Arrives Late No Longer Leaves Replicas Diverged

When one node deleted a record and another node patched or incremented it a moment later, a node that received the patch first ignored the delete. That node kept the record's fields from before the delete, the blob they referenced and their index entries, while the other nodes held only what the patch wrote. From v5.4.4, on a table with an audit log, the late delete removes what came before it and keeps the newer patches, so every node ends with the same record.

The delete is still ignored, as before, in these cases:

- The audit history newer than the delete is no longer complete, for example below the audit retention window, or on RocksDB after about 1,000 newer writes to the record.
- The table is sharded (`@sharded`).
- The record's primary key is an array (a composite key).
- The delete arrives as part of a database copy from another node.

On LMDB the reconciled record takes the delete's timestamp as its version, so a write that arrives later still, with a timestamp between the delete and the newer patch, is applied as if it were in order.

A patch with an `add` increment to a deleted or missing record could also store the increment instruction itself in place of a number on a table class with `loadAsInstance = false`, and the next increment replaced it. The increment now starts from an empty record.

Records that diverged before this release are not repaired by it. Restore an affected record with a full `PUT`, or replace the node's database with a copy from a node known to hold the right data. Every node needs this release for a late delete to reconcile on it: a node on an older version still ignores the delete.
