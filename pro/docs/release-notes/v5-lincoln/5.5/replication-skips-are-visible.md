---
section: 'Replication'
---

### Replication Skips Are Visible, and a Renamed Node's Writes Are Not Skipped

A peer could stop receiving a node's writes while every `cluster_status` field looked current. That happened when the peer still knew the node by an earlier name and listed the node's current name as an origin it receives from elsewhere. Records a sending node skips still advance the receiving peer's resume point, so those writes were lost for that peer. A node now sends its own writes to a peer that subscribes to it, even if the peer lists the node's current name among its exclusions, and a peer no longer excludes the node it is connected to. A failover subscription relayed through another node still excludes that node, whose writes arrive on its own connection. A skipped record can also no longer move a peer's resume point past a transaction whose other records have not been sent yet. `cluster_status` reports what each connection skipped, by reason, as `skippedRecords`; see [Skipped Records](/reference/v5/replication/clustering#skipped-records) and [harper#4819](https://github.com/HarperFast/harper/issues/4819).
