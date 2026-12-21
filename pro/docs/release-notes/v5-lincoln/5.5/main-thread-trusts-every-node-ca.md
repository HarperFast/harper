---
section: 'Replication'
order: 70
---

### Record-Lock Operations Reach a Peer Whose Own Row Has No CA

A record-lock operation such as an instance move's `record_lock_apply_homes`, and any other operation Harper sends from its main thread, failed with `self-signed certificate in certificate chain` when the target peer's own `hdb_nodes` row had no `ca`, which is the usual case for a peer that was not added with `add_node`. The main thread trusted only the root CAs and the target row's `ca`, while replication worker threads already trusted the `ca` of every row. The main thread now loads every row's `ca` at startup and as rows arrive, retrying with backoff if that load fails, so the operation succeeds when another row carries the peer's issuer. An issuer found on no row is still rejected, and the hostname is still checked.

Removing a node does not remove its CA from what a running thread trusts; the CA is dropped when the thread restarts. See [Revoking Certificates](/reference/v5/replication/overview#revoking-certificates) and [harper#5547](https://github.com/HarperFast/harper/pull/5547).
