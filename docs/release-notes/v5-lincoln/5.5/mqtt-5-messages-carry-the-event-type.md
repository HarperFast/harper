---
section: 'MQTT'
---

### MQTT 5 Subscribers Can Tell a Delete From a Null Value

An MQTT subscriber received a deleted record as the payload `null`, the same bytes as a record whose value is `null`, and had no way to tell a record write from a published message. A message Harper delivers to an MQTT v5 subscriber now carries a `type` user property, `put`, `delete`, `message` or `patch`, with the same values as the `type` field of server-sent events and WebSocket messages. Payloads are unchanged, and MQTT v3.1.1 subscribers receive the same bytes as before. A message has no `type` when its event has none, when the property would take it over the client's Maximum Packet Size or MQTT's 256 MiB packet limit, or when it comes from a node older than v5.5.0, so a client should treat a missing `type` as unknown. See [Event Type](/reference/v5/mqtt/overview#event-type) ([harper#2438](https://github.com/HarperFast/harper/issues/2438)).
