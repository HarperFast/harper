---
section: 'Replication'
order: 60
---

### Writes on a Restarted Node Reach Its Peers Sooner

A node's writes reach a peer over the connection that peer dials, and a peer backs off its redials while the node is down, up to 30 seconds apart. A node that came back could therefore acknowledge writes for up to 30 seconds before a peer received them. A peer now redials within about a second of the restarted node connecting to it for the same database, without resetting its backoff; a link that keeps failing without moving data is hurried this way at most once every 30 seconds. A peer that the restarted node does not subscribe to, or whose redial is held by a stalled copy or a persistent authorization rejection, keeps its existing schedule. See [harper#5382](https://github.com/HarperFast/harper/issues/5382).
