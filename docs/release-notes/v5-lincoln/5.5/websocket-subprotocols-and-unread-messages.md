---
section: 'REST'
---

### WebSocket Subprotocol Selection and a Limit on Unread Messages

A client that offers several WebSocket subprotocols is now answered with exactly one. Handlers register the subprotocols they speak with [`server.ws(listener, { subProtocol })`](/reference/v5/http/api#subprotocols), or with `subProtocol` under `rest` for REST resources; the handshake answers the first offered token registered on the port, whatever the path, and exposes it as `request.webSocketProtocol`. With no registered token offered, Harper answers the first offered token. Previously the uWebSockets transport echoed the whole offer, which clients reject when it lists more than one token, and an MQTT client offering `mqtt` after another token fell through to REST.

An accepted REST WebSocket connection is now closed with code `1009` once its resource leaves more than 4 MiB or 1,024 messages unread; before, they accumulated without limit. A resource that reads its messages, and a client that waits for replies before sending more, are not affected. See [closed connections](/reference/v5/rest/websockets#closed-connections).

On the uWebSockets transport, a connection whose send buffer is full (a client that stopped reading) is now closed with code `1011` instead of silently losing the messages that did not fit. A REST WebSocket connection now always aborts its request when it closes, also when a resource's `close` listener throws.
