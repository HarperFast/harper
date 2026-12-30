---
section: Replication
---

### A Record Keeps Its Expiry on Every Node

A node that joined a cluster did not receive each record's expiry with the copied data. It gave every copied record its own table's `expiration`, counted from the time of the copy, or no expiry when the table has none. A record with a shorter `expiresAt` lived longer on the new node, one with a longer `expiresAt` was removed early along with its blobs, and a record that had already expired but was not yet removed could be read again. A record written with `expiresAt: -1` on a table with an `expiration` also took the table's `expiration` on every other node, and on its own node after a restart that replayed the write.

The copy now carries the expiry of each record the sending node holds in full, and a write with `expiresAt: -1` is replicated and replayed with no expiry. On a table that still declares `@expiresAt`, a record with no expiry whose field holds a timestamp takes that timestamp at the next cleanup scan, as before.

What this does not change:

- Records copied or replicated before the upgrade keep the expiry they were given. Copying again into a node that already holds them does not correct it, because a record the node already has at the same version is skipped. To correct a node, remove it from the cluster and add a new, empty node that copies from a node holding the correct expiry, such as the one the records were written on. A node that received them before the upgrade passes on the expiry it stored.
- `expiresAt: -1` reaches a node only when the node that takes the write and every node that passes it on run this release. An older node logs and passes on the write without it, so during a rolling upgrade such a record can still take a table's `expiration` on other nodes. A node on 5.4.0 or earlier that receives it can also leave later writes of the same transaction without an expiry.
- A copied record's frame is 8 to 13 bytes larger, and so is a replicated write with `expiresAt: -1`. A transaction grows by that much for each such write. A copy or transaction whose frames were already within that margin of `replication.maxPayload` needs the limit raised.
- A record a node holds only as a placeholder for data stored on other nodes is still copied without its expiry.
