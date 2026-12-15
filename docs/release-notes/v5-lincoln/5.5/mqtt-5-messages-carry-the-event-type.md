---
section: 'MQTT'
---

### MQTT 5 Subscribers Can Tell a Delete From a Null Value

An MQTT subscriber received a deleted record as the payload `null`, the same bytes as a record whose value is `null`, and had no way to tell a record write from a published message. Every message Harper delivers to an MQTT v5 subscriber now carries a `type` user property, `put`, `delete`, `message` or `patch`, with the same values as the `type` field of server-sent events and WebSocket messages. Payloads are unchanged, and MQTT v3.1.1 subscribers receive the same bytes as before. A message goes without `type` when the property would take it over the Maximum Packet Size the client declared. See [Event Type](/reference/v5/mqtt/overview#event-type) ([harper#2438](https://github.com/HarperFast/harper/issues/2438)).
