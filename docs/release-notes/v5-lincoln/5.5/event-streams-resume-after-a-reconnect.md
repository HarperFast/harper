---
section: 'REST'
---

### Event Streams Resume After a Reconnect

A table's Server-Sent Events stream now issues event ids, and a reconnect that sends the last one in `Last-Event-ID` (an `EventSource` does this by itself) resumes from it. Before, the stream carried no ids and every reconnect started from the current time.

On RocksDB the id is a checkpoint token, sent as the `id` of a `harper-checkpoint` event. An `EventSource` fires no `message` event for it; a client that parses the stream itself must skip it. A reconnect with a token delivers the changes committed while the client was away, including a transaction that was still open when the token was issued, and another node of the cluster can resume it too when it can certify and serve the history the token names. Until the stream sends its first token (usually within ten seconds of connecting), and for the whole stream where it cannot issue one, such as on LMDB, each change event carries a position in the node's own log instead. A reconnect with a log position can miss a transaction that commits later with an earlier log key. [Resuming a Dropped Stream](/reference/v5/rest/server-sent-events#resuming-a-dropped-stream) lists when a stream sends each kind.

A position Harper can no longer resume is refused with `400`, `409` or `410`, or ends a running stream with an `event: harper-error` event that clears the client's id, instead of restarting from now. When another node's data is copied into its database, a collection's stream still sends the current records again and stays open, but it issues no position after the copy: its next reconnect is refused with `410`, as the response status or as a `harper-error` event once the replay has started, so the client loads the current state again and drops any records the copy removed. A stream for a single record or part of a collection ends at the copy instead. A single record's stream that resumes from a log position does not notice such a copy made while it was away. A client can receive an event twice after a resume, and an older change after a record's newer state while a collection's current records are being sent. It should ignore an event whose `version` is older than the record it holds. Until every node of a cluster runs 5.5, a reconnect that reaches an older node starts a new subscription as before.

A custom resource reads the header as `request.lastEventId`. See [In a Custom Resource](/reference/v5/rest/server-sent-events#in-a-custom-resource) ([harper#515](https://github.com/HarperFast/harper/issues/515)).
