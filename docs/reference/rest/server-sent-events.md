---
title: Server-Sent Events
sidebar_position: 60
sidebar_label: 'Server Sent Events'
---

<!-- Source: versioned_docs/version-4.7/developers/real-time.md (SSE section - primary) -->
<!-- Source: release-notes/v4-tucker/4.2.0.md (SSE support introduced) -->

# Server-Sent Events

<VersionBadge version="v4.2.0" />

Harper supports Server-Sent Events (SSE), a simple and efficient mechanism for browser-based applications to receive real-time updates from the server over a standard HTTP connection. SSE is a one-directional transport — the server pushes events to the client, and the client has no way to send messages back on the same connection.

## Connecting

SSE connections are made by targeting a resource URL. By default, connecting to a resource path subscribes to changes for that resource and streams events as they occur.

```javascript
let eventSource = new EventSource('https://server/my-resource/341', {
	withCredentials: true,
});

eventSource.onmessage = (event) => {
	let data = JSON.parse(event.data);
};
```

The URL path maps to the resource in the same way as REST and WebSocket connections. Connecting to `/my-resource/341` subscribes to updates for the record with id `341` in the `my-resource` table (or custom resource).

## Resuming a Dropped Stream

<VersionBadge version="v5.5.0" />

An `EventSource` reconnects by itself when its connection drops, and sends the last `id` it read in the `Last-Event-ID` header. A table's own event stream issues ids and resumes from them, so the events committed while the client was away are delivered after the reconnect. Nothing is needed in the client beyond the `EventSource` itself; a client that reads the stream another way sends the last `id` it read in that header.

```
GET /my-resource/ HTTP/1.1
Accept: text/event-stream
Last-Event-ID: eyJ2IjoxLCJzY29wZSI6...
```

Treat the id as opaque: store it and send it back unchanged. There are two kinds.

- **A checkpoint token** arrives as the `id` of an event named `harper-checkpoint`, whose `data` is an empty object. An `EventSource` records the id; the event fires no `message` event and needs no listener. A client that parses the stream itself must skip this event, since its `data` is not a change. The token marks a position in each node's transaction log, so another node of the cluster can resume it too when that node can certify and serve the history of every node the token names (it refuses the token with `409` or `410` otherwise), and it accounts for transactions that were still open when it was issued. Tokens are issued on RocksDB, by a database whose log positions are certified; the first usually arrives within ten seconds of connecting, and later ones as those positions advance. A stream that resumed from an id sends none until it has replayed what the client missed.
- **A log position** arrives on each change event until the stream has issued a token (the current records a collection's stream sends first carry none), and for the whole stream when it cannot issue one: on LMDB, and while a cluster node's history is not certified. None follows a copy into the database (below). It names a position in this node's log only. A transaction that commits after the event the id came from, but took its place in the log before it, is not delivered on resume. On RocksDB the id also names the database and the table, so another node, a restored database or a table that was dropped and created again refuses it (unless the application resumes from [log positions only](#resuming-from-log-positions-only)). LMDB checks only that the history after the position is still retained, so it does not notice a restored database. On both engines that check depends on the stream: a collection's stream is refused with `410` once the database has pruned history after the position, while a single record's stream is refused only when one of that record's own versions after the position is missing. A single record's stream that resumes from a log position does not notice another node's data having been copied into the database while it was away, which a collection's stream refuses with `410` when its replay reaches the copy (one exception is below).

Once a stream has issued a token, its events carry no id of their own, so the client keeps the token.

A resume replays the log from the position, so it does not send the current records again, and it can repeat events the client already has. Ignore an event whose `version` is older than the one held for that record `id`, and apply the rest: two events can carry the same `version` and differ, when a change that committed late was merged into the record. The rule also covers a write that commits while a collection's current records are being sent: its event can arrive after the record's newer state. For a record that changed more than once while the client was away, the replay delivers its current state rather than each change.

### Resuming From Log Positions Only

<VersionBadge version="v5.5.0" />

Tables' streams can resume from log positions instead of checkpoint tokens, by setting `eventStreamResume` in the [REST configuration](./overview.md#configuration):

```yaml
rest:
  eventStreamResume: position # the default is checkpoint
```

The option applies to every table served on the same REST route, which by default is every application's tables, so set it once: in one application or in the root `rest` section. An application that sets a different value on the same route fails to load. This applies on RocksDB; on LMDB a stream issues log positions either way, and an application branch, or a table whose history differs between nodes (declared with `replicate: false`, sharded, in a database with a `replicateTo` count, or in a database `replication.databases` leaves out), keeps checkpoint tokens. In this mode:

- Change events carry their log position as their `id` from the first event on, and the stream sends no `harper-checkpoint` events. The current records a collection's stream sends first carry none, and neither do the events a resumed stream replays before its position has been checked, or a change keyed below where this node's history of the table begins (such as one a copy carried in); the client keeps the id it has.
- The id names the database, the table and which incarnation of the table it is (dropping and creating the table again starts a new one), not the node, so a reconnect that reaches another node of the cluster resumes it, provided every node receives every write to the table (see the limits below). A node that has not yet applied the drop the id's incarnation followed refuses it with `409`. That node checks the position against its own history and refuses it with `410` when it cannot serve what follows: the history after the position is no longer retained (for a collection's stream; a single record's stream is judged by that record's own versions), the database was restored or copied after it, the table was created on that node after it, rows were copied into the database from another node above it, or the node was filled by a copy that started after it, or from a node whose log had already been pruned past it (it holds no log from before the copy started).
- An id issued in the other mode, including a checkpoint token, is refused with `409`, so changing the option makes clients that hold an id load the current state again.
- When another node's data is copied into the database underneath an open stream, the stream ends with `harper-error` and an empty `id` rather than [sending the current records again](#when-a-position-cannot-be-resumed), so the client reconnects and loads the current state.

What this mode gives up, compared with checkpoint tokens:

- A resume skips a write that committed, or arrived by replication, with a log position below the id while the client was away. A connected stream still delivers such a write when it arrives, unless the stream itself resumed and has already read past the write's position. An id resumes the stream it came from: sent to another URL of the same table, it is not refused, and that stream replays from the position instead of sending its current records first (a single record's stream sends the record's current state only when the record has no change after the position).
- Resuming on another node widens that window to the replication lag: a write the first node had not received yet, which the second node already holds below the position, is skipped.
- A quiet collection stream keeps an old position, which the retention floor can pass, and its resume is then refused with `410`.
- The checks for a restore, a copy, a table created after the position and a drop compare timestamps taken on different nodes, so they rely on the nodes' clocks agreeing. A gap in a node's replicated history is not detected, and neither is a table that replication routes leave out between some nodes, or a write sent to only some nodes: use this mode only where every node receives every write to the table. A node learns of a drop from the peers it replicates with, so a drop made while the cluster runs a version that does not pass drops on is detected only once a node that knows of it connects. An open stream keeps the incarnation it opened with, so a drop this node learns of later makes the ids it issues after that refused with `409`.
- A node filled by a copy on an earlier version did not record where that copy started, so it refuses every position with `410`, and issues none, until it first replicates on this version; after that it refuses those issued before then (or before the highest version the copy wrote, if a clock running ahead stamped that later). A copy on an earlier version that copied no rows left no trace, so it is not detected, and neither is a copy taken while rolled back to an earlier version by a node that recorded a fence before. A copy from a node still on an earlier version is taken to start when it arrives.
- A copy into the database counts for every table in it. After a copy from a node whose clock runs ahead, streams of any table in that database refuse the positions issued before it, and those opened after it issue no ids until this node's log positions pass the copy.
- Copies that overlap on one node are not fully detected. When a node receives a copy while it is sending one, the node it sends to can accept a position that skips a delete the incoming copy left out, for a table that received no copied row or for a single record's stream.

It suits tables written sequentially, by one node or one writer, and clients that re-read state or can miss an intermediate change.

### When a Position Cannot Be Resumed

Harper never answers a reconnect it cannot resume by silently starting from now. What happens depends on when it finds out:

| When                     | Response                                                                                                                                                                                                                  | What an `EventSource` does                                      |
| ------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------- |
| Before the stream starts | `400` (not an id this resource issued), `409` (issued for another table, database or engine, another incarnation of the table, or in the other resume mode), `410` (the history after the position is no longer retained) | Stops reconnecting and fires `error` with `readyState` `CLOSED` |
| After the stream started | An `event: harper-error` event whose `data.status` is `409` or `410` and whose `id` is empty, then the stream ends                                                                                                        | Forgets its id and reconnects, which starts a new subscription  |

In both cases the events in between are lost to this client, so it must load the current state again rather than keep what it has: a new subscription to a collection sends each current record, but not the records deleted in the meantime.

```javascript
let failures = 0;
function subscribe() {
	const eventSource = new EventSource('https://server/my-resource/');
	eventSource.onopen = () => (failures = 0);
	// apply() ignores an event whose version is older than the record it holds
	eventSource.onmessage = (event) => apply(JSON.parse(event.data));
	// an empty id means the position is gone and the stream restarts from the current state
	eventSource.addEventListener('harper-error', (event) => {
		if (event.lastEventId === '') clearLocalState();
	});
	eventSource.onerror = () => {
		if (eventSource.readyState !== EventSource.CLOSED) return; // reconnecting by itself
		clearLocalState();
		// a refusal that repeats, such as 403 or 404, must not reconnect forever
		if (++failures <= 5) setTimeout(subscribe, 5000);
	};
}
```

When another node's data is copied into the database underneath an open collection stream, the stream (in the default `checkpoint` mode) sends the table's current records again and stays open. The copy records none of its changes as events, and it can also remove records, which the records sent again cannot show. So the stream issues no position for the rest of the connection: a `harper-checkpoint` event moves a log position the client holds to the copy's own, and a reconnect with that id, or with any id or token from before the copy, is refused with `410` once its replay reaches the copy. The client then loads the current state again, as for any `410`, which also drops the records the copy removed. One gap remains: a log position from a write that another node keyed ahead of this node's clock can resume past a copy that the client did not see, because it was disconnected when the copy landed or before that `harper-checkpoint` event reached it. A stream for a single record, or for part of a collection such as `/my-resource/group/`, cannot send its records again in place, so it ends with `harper-error` and an empty `id` instead.

No id is issued for a position before such a copy, or before the server last started, because a resume from it would be refused. A stream opened soon after either one gets log positions first. Its first token follows once every node's certified position has passed that point: within about ten seconds on a single node, and up to a minute in a cluster. A change that was already being written when the copy finished can arrive with no id; the client keeps the id it has.

On LMDB retention is recorded for the whole database, so pruning another table's history can also refuse a collection stream's position with `410`.

### When a Subscriber Falls Behind

<VersionBadge version="v5.4.4" />

Harper holds the events of a subscriber that is not reading them, up to [`subscriptions.maxQueuedEvents`](../configuration/options.md#subscriptions) (10,000 by default). When one subscriber falls more than that many events behind, because they arrive faster than it reads them, Harper ends its subscription rather than hold more, and other subscribers are unaffected. A stream still reading its initial records or a resume is ended the same way once the changes that arrived meanwhile outnumber what it has read by that many. The stream ends with an `event: harper-error` event whose `data` is `{"error":"SUBSCRIPTION_OVERFLOW","status":503,...}`; a client that stopped reading receives it after the events it had not yet read. The event carries no `id`, so an `EventSource` keeps its last id and resumes from it on its next reconnect, through the replay above, as after any dropped connection. Only when the stream issues no positions, after another node's data was copied into the database, does the event's `id` come empty, so the client loads the current state again.

The same limit applies to a [WebSocket](./websockets.md#when-a-subscriber-falls-behind) and to [MQTT](../mqtt/overview.md#when-a-subscriber-falls-behind). A subscription a resource returns as NDJSON ends with a `$harperStreamError` record, and one returned as JSON, CBOR or MessagePack ends with its response cut off rather than completed. In application code, a `for await` loop over a table's `subscribe()` that falls this far behind receives the `SubscriptionOverflowError` as its last value; a resource that forwards a subscription through its own async generator ends an SSE, NDJSON or WebSocket stream the same way, whether it forwards with `yield*` or throws that value. Any other wrapper, and any JSON, CBOR, MessagePack or CSV response, must throw it: a yielded one is written as the last row and the response completes.

### In a Custom Resource

These ids belong to a table's own stream. A resource that defines its own `connect()` or `subscribe()`, including a class that extends a table, issues its own ids (the `id` of each event it yields) and reads the header itself, as `lastEventId` on the request:

```javascript
export class ConversationFeed extends Resource {
	static async *connect(target, incomingMessages, request) {
		for await (const turn of turnsAfter(target.id, request.lastEventId)) {
			yield { event: 'turn', data: turn, id: turn.id };
		}
	}
}
```

`request.lastEventId` is `undefined` when the client sent no `Last-Event-ID`. This `connect()` is `static`, so Harper does not end its stream when the user [loses access](#connect-handler).

### Upgrading a Cluster

A node running a version before v5.5.0 ignores `Last-Event-ID` and starts a new subscription. While a cluster runs both versions, a reconnect that reaches such a node is not resumed and is not refused.

## `connect()` Handler

SSE connections use the same `connect()` method as WebSockets on resource classes, with one key difference: since SSE is one-directional, `connect()` is called without an `incomingMessages` argument.

```javascript
export class MyResource extends Resource {
	async *connect() {
		// yield messages to send to the client
		while (true) {
			await someCondition();
			yield { event: 'update', data: { value: 42 } };
		}
	}
}
```

The default `connect()` behavior subscribes to the resource and streams changes automatically.

Harper ends the stream that an instance `connect()` returns when the user loses access or the token expires. A `static` `connect()`, as in some examples on this page, does its own authorization: Harper does not end its stream then, so it must check for itself whether the user may still read.

## Reading the request in `connect()`

To read the incoming request (query parameters, headers, the path), define `connect()` as a **`static`** method. Its first argument is the `RequestTarget`, which exposes the query string via `target.get()`. Because `target` is an ordinary argument, it is captured in the generator's scope — read it directly inside the `async *connect()` body:

```js
export class Search extends Resource {
	static async *connect(target) {
		const query = target.get('q'); // GET /Search?q=harper
		const apiKey = target.get('api_key');
		for (const hit of await runSearch(query)) yield { data: hit };
	}
}
```

This works even though the generator body doesn't begin executing until the first event is requested — the `target` argument is already bound when `connect()` is called.

> **Note:** the `RequestTarget` argument is only passed to a **`static`** `connect()`. An instance method's first argument is not the target, so define `connect()` as `static`.

### Doing synchronous work before streaming

If you must read the request and act on it _synchronously_ — before the stream starts — split `connect()` into a reader that returns a separate generator. This is also required when reading the request `context` via `getContext()`, which must be captured in the synchronous call frame: it is no longer available once the generator body is deferred to the first event.

```js
export class Search extends Resource {
	static connect(target) {
		const query = target.get('q');
		if (!query) throw new Error('q is required'); // reject before streaming starts
		return this.stream(query);
	}
	static async *stream(query) {
		for (const hit of await runSearch(query)) yield { data: hit };
	}
}
```

## When to Use SSE vs WebSockets

|                 | SSE                                   | WebSockets                       |
| --------------- | ------------------------------------- | -------------------------------- |
| Direction       | Server → Client only                  | Bidirectional                    |
| Transport       | Standard HTTP                         | HTTP upgrade                     |
| Browser support | Native `EventSource` API              | Native `WebSocket` API           |
| Use case        | Live feeds, dashboards, notifications | Interactive real-time apps, MQTT |

SSE is simpler to implement and has built-in reconnection in browsers. For scenarios requiring bidirectional communication, use [WebSockets](./websockets.md).

## See Also

- [WebSockets](./websockets.md) — Bidirectional real-time connections
- [MQTT Overview](../mqtt/overview.md) — Full MQTT pub/sub documentation
- [REST Overview](./overview.md) — HTTP methods and URL structure
- [Resources](../resources/overview.md) — Custom resource API including `connect()`
