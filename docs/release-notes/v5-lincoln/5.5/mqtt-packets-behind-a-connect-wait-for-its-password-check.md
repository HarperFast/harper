---
section: 'MQTT'
---

### Packets Sent Right Behind a CONNECT With a Password Are Served

An MQTT client that sends a `SUBSCRIBE`, a `PUBLISH` or any other packet right behind a `CONNECT` that carries a user name and password, without waiting for the `CONNACK`, is no longer disconnected. Harper held no session for such a `CONNECT` while it checked the password, so it closed the connection at the next packet. It now holds those packets (up to 1,024 or 4 MiB, as for a `CONNECT` without credentials), sends the `CONNACK`, and handles them in the order they arrived. If the password is wrong, it answers with the failure `CONNACK` only and none of the held packets takes effect. See [MQTT overview](/reference/v5/mqtt/overview).
