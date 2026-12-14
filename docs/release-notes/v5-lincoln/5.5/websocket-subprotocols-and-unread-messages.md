---
section: 'REST'
---

### WebSocket Subprotocol Selection and a Limit on Unread Messages

A client that offers several WebSocket subprotocols is now answered with one its server speaks. Handlers register the subprotocols they speak with [`server.ws(listener, { subProtocol })`](/reference/v5/http/api#subprotocols), or with `subProtocol` under `rest` for REST resources; the handshake answers the first offered token registered on the port, whatever the path, and exposes it as `request.webSocketProtocol`. With no registered token offered, Harper answers the first offered token, as it always did. Previously that first token was answered even when a later one was the one the server speaks, so an MQTT client offering `mqtt` after another token fell through to REST. An offer with an empty, invalid or repeated token is now refused with `400` on the uWebSockets transport too, as the Node transport already did.

An accepted REST WebSocket connection is now closed with code `1009` once its resource leaves more than 4 MiB or 1,024 messages unread; before, they accumulated without limit. A single unread message may exceed 4 MiB, up to the server's maximum message size. When the client disconnects, a resource's `for await` over its messages now ends, rather than waiting for one that cannot arrive. A resource that reads each message as it arrives, and a client that waits for replies before sending more, are not affected; a resource that keeps the default `connect()`, such as a table, never reads them, and Harper now discards them as they arrive once its `connect()` runs. See [closed connections](/reference/v5/rest/websockets#closed-connections).

On the uWebSockets transport, a connection whose send buffer is full (a client that stopped reading) is now closed with code `1011` (the client may see `1006` if the close frame does not fit either) instead of silently losing the messages that did not fit. A REST WebSocket connection now always aborts its request when it closes, also when a resource's `close` listener throws.
