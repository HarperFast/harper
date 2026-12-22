---
section: 'Replication'
---

### No Replication Hole From a Clone's Temporary Admin

A clone authenticated by token or certificate, and installed without an admin username, creates a temporary `clone-temp-admin` user and deletes it once synchronized. With cluster record locks on, a node that then joined by base copy from a node still holding that deleted user recorded a replication hole in `system.hdb_user`, and logged that cluster locks could not prove freshness for it until the node was recloned. The copy now carries the deletion (see Deletions in a Base Copy), so the joining node records no hole. Harper Pro 5.4.0 and 5.4.1 lack this fix; only the copy source needs a release with it, as for every deletion a base copy carries, and the joining node needs no upgrade. A copy from a source that recorded this deletion before it ran 5.4 still arrives without it and leaves the hole, as that note describes, until the source's record of it expires after `logging.auditRetention` (longer if the source received it by copy). A node that already recorded the hole keeps it: until that node is recloned, it refuses every cluster lock on `system.hdb_user` that needs proof of freshness for writes from the node that deleted the temporary admin. See [harper-pro#1451](https://github.com/HarperFast/harper-pro/issues/1451).
