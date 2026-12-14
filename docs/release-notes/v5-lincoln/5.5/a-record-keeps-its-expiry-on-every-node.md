---
section: Replication
---

### A Record Keeps Its Expiry on Every Node

A node that joined a cluster did not receive each record's expiry with the copied data. It gave every copied record its own table's `expiration`, counted from the time of the copy, or no expiry when the table has none. A record with a shorter `expiresAt` lived longer on the new node, one with a longer `expiresAt` was removed early along with its blobs, and a record that had already expired but was not yet removed could be read again. A record written with `expiresAt: -1` on a table with an `expiration` also took the table's `expiration` on every other node, and on its own node after a restart that replayed the write.

The copy now carries each record's expiry, and a write with `expiresAt: -1` is replicated and replayed as a record that never expires. Records copied or replicated before the upgrade keep the expiry they were given; copy the node again from a peer to correct them. `expiresAt: -1` reaches a node only through peers that run this release: an older node in between passes the write on without it.
