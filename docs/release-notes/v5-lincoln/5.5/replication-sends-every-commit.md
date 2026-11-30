---
section: Replication
---

### Replication No Longer Holds a Commit Back Until the Next Write

On LMDB, outbound replication could miss a local commit and not send it to its peers until another write on the same database, leaving the nodes diverged until then. Harper now refreshes the LMDB read snapshot before it wakes replication, which removes that delay. Rarer cases that could skip the wake on either storage engine, such as the last local subscriber ending as a commit arrived, are fixed too.
