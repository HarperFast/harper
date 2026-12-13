---
section: 'Replication'
order: 20
---

### Deletions in a Base Copy

A node that joined or rejoined a cluster through a base copy kept no record of rows the copy source had deleted, so a later delivery of a write older than the delete recreated the row on that node alone. A removed node could come back in that node's `hdb_nodes` and sharding membership this way. On RocksDB storage the copy now carries each deletion the source recorded on 5.4 or later, and the receiving node keeps it, so an older write loses there as it does on the source. Harper Pro 5.4.0 and 5.4.1 lack this fix. Only the copy source needs a release with it: a receiver on 5.4.0 or 5.4.1 on RocksDB keeps the copied tombstone, and a receiver on 5.2 or 5.3, or on LMDB, applies the deletion as an ordinary delete, so a node rolled back to 5.2 or 5.3 also drops rows deleted while it was away. On LMDB each such deletion costs about what copying a row costs, and 5.2 or 5.3 on RocksDB pays less but still more than before, so a copy from a source with many recent deletions takes longer. The copy still drops a deletion recorded before 5.4, on LMDB, or under a later patch to the same row. A node that joined by copy before upgrading keeps that exposure for rows deleted before it joined, until the source's own record of those deletes expires after `logging.auditRetention` and the source accepts the same older write too. See [harper-pro#1331](https://github.com/HarperFast/harper-pro/issues/1331).
