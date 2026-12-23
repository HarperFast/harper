---
section: 'Replication'
order: 60
---

### Rejected Replication Connections Back Off and Report Their Status

A replication connection that a peer rejects as a matter of policy (no `hdb_nodes` entry for this node, an untrusted certificate, a node-name mismatch, a route that denies the subscription) used to be retried on the same half-second-to-30-second schedule as a network fault, logging on every attempt and leaving no status. A rejection that persists for 30 seconds is now retried after a random delay of 30 seconds or more, whose upper bound doubles with each attempt up to 10 minutes, and each of those attempts sets a `get_status` entry `replication.connection.<peer>/<database>` at level `error` with the number of rejected attempts, the peer's reason and the next retry; the entry clears once the peer serves the subscription again. `cluster_status` reports the peer's close reason as `lastConnectionError.reason`, a peer that refuses a certificate during the TLS handshake says so instead of answering `Unauthorized`, and the rejecting side no longer prints its full node and certificate-authority lists on every attempt. See [Rejected connections](/reference/v5/replication/clustering#rejected-connections) and [harper#1635](https://github.com/HarperFast/harper/issues/1635).
