---
section: 'Subscriptions'
---

### A Subscriber That Falls Too Far Behind Is Disconnected

A subscriber that stopped reading, or read more slowly than its table was written, had every event held in memory for it until it caught up, so one such subscriber could grow a worker's heap without limit. Harper now ends that subscription once it falls more than [`subscriptions.maxQueuedEvents`](/reference/v5/configuration/options#subscriptions) events behind (10,000 by default), and other subscribers are unaffected. A Server-Sent Events stream ends with a `harper-error` event (`SUBSCRIPTION_OVERFLOW`, status `503`) and keeps the client's `Last-Event-ID` unless a reload has reset the stream's positions, so an `EventSource` resumes as after any dropped connection. A WebSocket closes with code `1013`. An MQTT connection closes, after `DISCONNECT` with reason code `0x97` on MQTT 5, and a durable session resumes from its last acknowledged message. Code that reads a subscription in-process with `for await` receives the `SubscriptionOverflowError` as its last value, and the loop then ends. The `subscription-overflow` analytics metric counts these disconnects by transport. See [When a Subscriber Falls Behind](/reference/v5/rest/server-sent-events#when-a-subscriber-falls-behind) ([harper#1566](https://github.com/HarperFast/harper/issues/1566)).
