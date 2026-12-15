---
section: 'Subscriptions'
---

### A Record Subscription No Longer Misses a Write Committed While It Starts

A subscription to one record, such as an MQTT topic, a server-sent event stream or a WebSocket on a record's path, read the record before the request was authorized and started listening afterwards. A write or delete that committed in between was never delivered: a new subscriber received the earlier value, or a record that had since been deleted, and a subscriber resuming from a position (an SSE `Last-Event-ID`, a durable MQTT session, a `startTime`) did not receive the change at all. The record is now read once the subscription is listening, so the change arrives as the current value or in the replay.

A write committed on another thread just as the subscription started could also arrive twice, once as the starting value and once as a live event. It now arrives once. A durable MQTT session subscribed at QoS 1 or 2, and a subscription to raw events, can still receive it twice.

A subscription opened inside a transaction that has already written to the same record now starts from the committed value and receives that write when the transaction commits. On RocksDB it used to receive the uncommitted value at once, even if the transaction was then aborted, and again on commit. The current value a record subscription starts with is always the stored record: a value a caching table loaded from its source without storing it is not sent. See [`subscribe()`](/reference/v5/resources/resource-api).
