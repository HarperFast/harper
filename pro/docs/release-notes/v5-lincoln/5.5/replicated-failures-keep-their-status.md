---
section: 'Replication'
---

### A Failed Peer's Status in `replicated`

When a replicated operation fails on a peer, its entry in the response's `replicated` array is `{ "status": "failed", "reason": "...", "node": "..." }`. When the peer answered with an error that has an HTTP status, such as a `400` for a configuration parameter it does not recognize, the entry now also has `statusCode`, the status that peer decided. A peer that could not be reached or did not answer has no `statusCode`. A peer older than v5.4.2 sends only its error's text, so its entry has `statusCode` only for a `ClientError`, which reads as `400`. A replicated `deploy_component` keeps the field on the peer's entry in the deployment's `peer_results`, and so in the `failed_peers` a failed deploy reports. See [Set Configuration](/reference/v5/configuration/operations#set-configuration).
