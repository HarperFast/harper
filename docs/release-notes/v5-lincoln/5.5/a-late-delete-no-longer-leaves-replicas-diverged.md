---
section: Replication
---

### A Delete That Arrives Late No Longer Leaves Replicas Diverged

When one node deleted a record and another node patched or incremented it a moment later, a node that received the patch first ignored the delete. That node kept the record's fields from before the delete, the blob they referenced and their index entries, while the other nodes held only what the patch wrote. On a table with an audit log, the late delete now removes what came before it and keeps the newer patches, so every node ends with the same record. When the newer history is no longer complete, for example below the audit retention window, the delete is still ignored, as before.

A patch with an `add` increment to a deleted or missing record could also store the increment instruction itself in place of a number on a table class with `loadAsInstance = false`, and the next increment replaced it. The increment now starts from an empty record.

Records that diverged before this release are not repaired by it: a later full `PUT` of the record, or a fresh copy of the database from a node that holds the right data, brings them back in line. Every node needs this release for the delete to reconcile on it.
