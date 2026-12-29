---
title: WebSockets
sidebar_position: 50
sidebar_label: 'WebSockets'
---

<!-- Source: versioned_docs/version-4.7/developers/real-time.md (WebSockets and ordering sections - primary) -->
<!-- Source: release-notes/v4-tucker/4.2.0.md (WebSocket support introduced) -->
<!-- Source: release-notes/v4-tucker/4.3.0.md (CRDT support) -->

# WebSockets

<VersionBadge version="v4.2.0" />

Harper supports WebSocket connections through the REST interface, enabling real-time bidirectional communication with resources. WebSocket connections target a resource URL path — by default, connecting to a resource subscribes to changes for that resource.

## Configuration

WebSocket support is enabled automatically when the `rest` plugin is enabled. To disable it:

```yaml
rest:
  webSocket: false
```

### Subprotocols

<VersionBadge version="v5.5.0" />

To answer a client that offers several WebSocket subprotocols with one your resources speak, list them under `rest`:

```yaml
rest:
  subProtocol: [harper-v2, harper-v1]
```

Every application that serves the same REST route adds the tokens it lists, unless the first of them turned WebSockets off with `webSocket: false`, in which case the route serves no REST WebSockets. The handshake answers the first offered token that is listed (or that another handler on the port registered, as MQTT registers `mqtt`), and a resource reads it from its context as `webSocketProtocol`. When no offered token is listed, Harper answers the first offered token, and `webSocketProtocol` is `undefined`. See [`server.ws()` subprotocols](../http/api.md#subprotocols).

## Connecting

A WebSocket connection to a resource URL subscribes to that resource and streams change events:

```javascript
let ws = new WebSocket('wss://server/my-resource/341');
ws.onmessage = (event) => {
	let data = JSON.parse(event.data);
};
```

By default, `new WebSocket('wss://server/my-resource/341')` accesses the resource defined for `my-resource` with record id `341` and subscribes to it. When the record changes or a message is published to it, the WebSocket connection receives the update.

## Custom `connect()` Handler

WebSocket behavior is driven by the `connect(incomingMessages)` method on a resource class. The method must return an async iterable (or generator) that produces messages to send to the client. For more on implementing custom resources, see [Resource API](../resources/resource-api.md).

**Simple echo server**:

```javascript
export class Echo extends Resource {
	async *connect(incomingMessages) {
		for await (let message of incomingMessages) {
			yield message; // echo each message back
		}
	}
}
```

**Using the default connect with event-style access**:

The default `connect()` returns a convenient streaming iterable with:

- A `send(message)` method for pushing outgoing messages
- A `close` event for cleanup on disconnect

```javascript
export class Example extends Resource {
	connect(incomingMessages) {
		let outgoingMessages = super.connect();

		let timer = setInterval(() => {
			outgoingMessages.send({ greeting: 'hi again!' });
		}, 1000);

		incomingMessages.on('data', (message) => {
			outgoingMessages.send(message); // echo incoming messages
		});

		outgoingMessages.on('close', () => {
			clearInterval(timer);
		});

		return outgoingMessages;
	}
}
```

## Closed Connections

Harper closes a WebSocket connection it will not serve, with a close code that says why:

| Code   | Meaning                                                                                   |
| ------ | ----------------------------------------------------------------------------------------- |
| `1007` | A message could not be decoded as the connection's content type                           |
| `1009` | Too much data was sent before the connection was accepted, or left unread by its resource |
| `1011` | No resource handles the path, or the resource failed                                      |
| `3000` | The credentials were rejected                                                             |
| `3003` | The user is not allowed to connect to the resource                                        |

<VersionBadge type="changed" version="v5.5.0" /> When a resource fails with an error written for the client, a `ClientError` or any error that sets `expose: true`, the close reason is the error's class name and message. For any other error, the reason is its class name and the text of its HTTP status (`statusCode`), or `Internal Server Error` when it has none, and the message is logged instead, since it can name a file path or other server detail. A subscription that fails after it started sending closes the same way, whether `connect()` returns the subscription itself or a stream that forwards its events, for example with `yield*`. A resource that builds its own messages from the events receives the error as the last one, and should throw it. Any other error a resource yields is sent as a message.

A connection's content type comes from the path extension (`.json`, `.cbor`, `.msgpack`) when there is one, otherwise from the `Content-Type` header of the upgrade request. It applies to every message, including those sent before the connection is accepted.

A client may send messages as soon as the connection opens, before Harper has authenticated it. Harper holds those messages and delivers them in order once the connection is accepted. <VersionBadge type="changed" version="v5.5.0" /> It holds at most 4 MiB or 1,024 messages for a connection that is not yet accepted, and closes one that sends more with code `1009`. A client that sends large messages on open should wait for the first message from the server, or keep the first messages small.

<VersionBadge type="changed" version="v5.5.0" /> Once a connection is accepted, the messages its resource has not yet read are limited to 4 MiB or 16,384 messages; a connection that sends more is closed with code `1009`, and the unread messages are discarded. A single unread message may be larger than 4 MiB, up to the server's maximum message size, so a resource that is busy when a large message arrives still receives it. A client that waits for replies before sending more is not affected; one that sends without waiting can outrun a resource that waits on other work for each message, and is closed once the resource falls that far behind. A resource that keeps the default `connect()`, as a table does, never reads what the client sends, so once its `connect()` runs, Harper discards those messages as they arrive; only messages sent before then count toward the limit. When the client disconnects, a resource's `for await` over its messages ends rather than waiting for one that cannot arrive; messages it had not read may be discarded. Before 5.5 those messages accumulated without limit, including on a resource that never reads them, such as a table's default `connect()`, which now discards them.

After Harper refuses a connection with one of these codes, or a resource's response ends, it reads no more messages from that connection. A client that does not answer the close frame, or keeps sending, is disconnected: within two seconds on the default HTTP server.

MQTT over WebSockets has the same limit before a connection is accepted, and the same disconnect when the credentials sent with the WebSocket upgrade request are rejected. A refusal of the MQTT `CONNECT` packet itself is answered with a `CONNACK`, as described in [MQTT Overview](../mqtt/overview.md).

## When a Subscriber Falls Behind

<VersionBadge version="v5.4.4" />

A WebSocket subscribed to a table is closed with code `1013` (Try Again Later) and a reason starting `SubscriptionOverflowError:` when it falls more than [`subscriptions.maxQueuedEvents`](../configuration/options.md#subscriptions) events behind, because the client is not reading or reads more slowly than the table is written. A client that stopped reading receives the close after the messages it had not yet read. The messages that were waiting are not sent, so a client that reconnects reloads the current state of the records it follows; a custom `connect` can instead subscribe with `startTime` from the last change the client applied (see [Resuming from a position](../resources/resource-api.md#resuming-from-a-position)). See [When a Subscriber Falls Behind](./server-sent-events.md#when-a-subscriber-falls-behind). This close is not followed by the two-second disconnect described under [Closed Connections](#closed-connections), so a client that is only slow can still read up to it.

## MQTT over WebSockets

Harper also supports MQTT over WebSockets. The sub-protocol must be set to `mqtt` as required by the MQTT specification:

```http
Sec-WebSocket-Protocol: mqtt
```

<VersionBadge type="changed" version="v5.5.0" /> With [`mqtt.webSocket`](../mqtt/configuration.md#mqttwebsocket) enabled, a client that offers `mqtt` among other subprotocols is answered with `mqtt`, unless it offers, before `mqtt`, a token another handler on the port registered. It is connected to MQTT unless a component mounted at the request's host and path registered a WebSocket handler not ordered after `mqtt`, in which case that component's handlers receive it.

See [MQTT Overview](../mqtt/overview.md) for full MQTT documentation.

## Message Ordering in Distributed Environments

Harper prioritizes low-latency delivery in distributed (multi-node) environments. Messages are delivered to local subscribers immediately upon arrival — Harper does not delay messages for inter-node coordination.

In a scenario where messages arrive out-of-order across nodes:

- **Non-retained messages** (published without a `retain` flag): Every message is delivered to subscribers in the order received, even if out-of-order relative to other nodes. Good for use cases like chat where every message must be delivered.
- **Retained messages** (published with `retain`, or PUT/updated in the database): Only the message with the latest timestamp is kept as the "winning" record. Out-of-order older messages are not re-delivered. This ensures eventual consistency of the most recent record state across the cluster. Good for use cases like sensor readings where only the latest value matters.

## See Also

- [Server-Sent Events](./server-sent-events.md) — One-way real-time streaming
- [MQTT Overview](../mqtt/overview.md) — Full MQTT pub/sub documentation
- [REST Overview](./overview.md) — HTTP methods and URL structure
- [Resources](../resources/overview.md) — Custom resource API including `connect()`
