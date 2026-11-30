---
section: Replication
---

### Replication No Longer Holds a Commit Back Until the Next Write

On LMDB, outbound replication could miss a local commit and not send it to its peers until another write on the same database, leaving the nodes diverged until then. A commit from another thread is now visible to replication when that commit wakes it. Rarer cases that could skip the wake on either storage engine, such as the last local subscriber ending as a commit arrived, are fixed too.
