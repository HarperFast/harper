---
section: Bug Fixes
---

A WebSocket client that Harper refuses (rejected credentials, or a path no resource handles) can no longer make a worker run out of memory by continuing to send messages. Harper stops reading from a connection once it has refused it or its response has ended, and disconnects a client that does not answer the close within two seconds or keeps sending. Messages sent before a connection is accepted are limited to 4 MiB or 1,024 messages; a connection that sends more is closed with code 1009. A message that cannot be decoded closes its connection with code 1007 instead of raising an uncaught exception in the worker. MQTT over WebSockets has the same limit, and the same disconnect when the credentials sent with the upgrade request are rejected. See [closed connections](/reference/v5/rest/websockets#closed-connections).
