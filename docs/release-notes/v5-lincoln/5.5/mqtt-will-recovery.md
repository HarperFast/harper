---
section: Bug Fixes
---

MQTT clients that reconnect during a restart keep their new [last will](/reference/v5/mqtt/overview#last-will). Graceful stops publish wills before closing connections and wait a bounded time for replication. After a crash, a standalone node recovers outstanding wills, while a node with replication peers discards them to protect clients already online elsewhere. A worker that is stopping no longer accepts new MQTT TCP or TLS connections, so a client connecting during a restart reaches a running worker or is refused, instead of being disconnected before CONNACK. An MQTT-over-WebSocket connection that reaches a stopping worker is closed with WebSocket code 1001.
