---
section: MQTT
---

### MQTT Analytics Say Why Connections Are Refused or End, and Whether Delivery Is Keeping Up

New analytics rows count each refused MQTT connection by reason, including client certificates the TLS layer rejects on the MQTT secure port, wrong passwords, `authorizeClient` denials, protocol errors and connections turned away during a shutdown, and refused SUBSCRIBE filters and PUBLISHes, including undecodable payloads. Each accepted connection's end is counted by cause: client disconnect, lost connection, keepalive timeout, takeover by a newer connection, server shutdown, socket error or server error. Gauges report live subscriptions, unacknowledged and queued messages, connections waiting on a full socket, a count of deliveries that found the socket full, and a sampled distribution of the time from a write to its delivery. The existing `connection` rows are unchanged. See [MQTT / WebSocket metrics](/reference/v5/analytics/overview#mqtt--websocket-metrics).
