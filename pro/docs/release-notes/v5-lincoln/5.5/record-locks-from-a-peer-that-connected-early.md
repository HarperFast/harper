---
section: Replication
---

### Record Locks Work From a Peer That Connected Before It Was Added

A replication peer that connected before this node had its `hdb_nodes` row could have its record-lock requests refused with 403 for as long as that connection lasted, so lock calls failed with 503 `LOCK_UNAVAILABLE` until the connection was replaced. Each operation on such a connection now identifies the peer again, as a reconnect would, and runs as the node once its row has arrived. A certificate the node would refuse still gets 403, and a peer that is not a node keeps the access it was admitted with. No configuration is needed.
