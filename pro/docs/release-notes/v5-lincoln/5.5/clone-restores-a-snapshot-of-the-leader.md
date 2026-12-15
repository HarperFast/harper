---
section: 'Replication'
---

### A Clone Restores a Snapshot of the Leader

A node cloned with a leader username and password or a token now fetches each database as one snapshot of the leader, the archive `get_backup` produces, and restores it instead of receiving every row through replication. It then receives what the leader wrote from shortly before the snapshot onward. Records, deletions, indexes, blobs and the audit history all arrive with the snapshot, so a large database takes about as long to clone as it takes to download and verify.

A database is still copied row by row when the snapshot cannot stand in for it: when either node uses the LMDB engine, the leader and the clone run different release lines (for example 5.4 and 5.5), the database is sharded, it holds a table declared `replicate: false`, it already exists on the clone, a replication route or node limits what replicates (a direction, a database or excluded tables), or the clone authenticates with a certificate. A snapshot the leader refuses also falls back to the copy, and the clone logs why. While the leader is itself receiving a row copy of the database, or a snapshot cannot be fetched or restored for another reason, the clone waits and tries again for up to 20 minutes; after that, setup stops and resumes on the next start. The leader user must be a `super_user`, as cloning already requires. Set `CLONE_SKIP_SNAPSHOT=true` on the clone to copy every database row by row as before.

The nodes already in the cluster no longer copy the clone's database back from it. Each one replays the clone's own writes from the moment it joined, provided it reaches every other node that wrote to the database directly, or holds the whole history of one that has left the cluster. Otherwise, or once the clone has restarted, that node copies the database from the clone as before.

A database cloned from a snapshot records this node under an id other than 0, which releases before 5.5 do not read. A node holding one cannot be downgraded below 5.5; to return to an earlier release, clone the node again with `CLONE_SKIP_SNAPSHOT=true`.
