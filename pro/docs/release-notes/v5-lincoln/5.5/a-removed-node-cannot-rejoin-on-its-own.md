---
section: 'Replication'
---

### A Removed Node Cannot Rejoin on Its Own

After `remove_node`, a node that still held its membership could reconnect to the node that removed it and resume receiving its replicated data. That happens when the removed node was down or unreachable at the time, so it never received the removal and still lists the remover as a peer: on its next start it reconnects, and the remover accepted the connection on the strength of the removed node's certificate alone. The remover now refuses that connection with close code `1008` and `no hdb_nodes entry for <name>`, as it refuses any unknown node, until the node is added again with `add_node`. See [Remove Node](/reference/v5/replication/clustering#remove-node) and [harper#4859](https://github.com/HarperFast/harper/issues/4859).
