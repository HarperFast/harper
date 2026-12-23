---
section: 'Replication'
---

### Replicated `set_configuration` Reaches the Other Nodes

`set_configuration` with `replicated: true` changed only the node it was sent to. Every other node refused it with `unrecognized config parameter: requestId`, which also hid a refusal of that node's own, such as a setting its environment defines. The other nodes now apply the change, and each one's entry in `replicated` reports its own result. A node that has not been upgraded can still refuse, so upgrade every node before relying on it.

The entries in `replicated`, for every replicated operation, no longer carry a `requestId` field. It was an internal identifier of the connection between two nodes. See [harper#4897](https://github.com/HarperFast/harper/issues/4897).
