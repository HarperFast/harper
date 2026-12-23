---
section: 'Upgrade Notes'
---

### Prefix Wildcard Subscriptions Receive Retained Rows

An MQTT subscription to a wildcard under a path, such as `Sensor/plant/#` or `Sensor/plant/+`, now receives the current value of each matching record as a retained message when it subscribes, as `Sensor/#` already did. Earlier versions sent none for these topics, so a client showed no data until a record changed. A Server-Sent Events or WebSocket subscription to a path collection (`/Sensor/plant/`) also receives those records when it subscribes. After a bulk copy reloads the table, a subscriber to such a path that is re-sent its records (a WebSocket or clean MQTT session) now receives the copied ones too, and a durable MQTT session the reload resets gets them back by resubscribing. An event stream for a path still ends at the reload, and its client receives the records when it reconnects. A `+` subscription that resumes from a `startTime` replays only direct children, as its live updates do; earlier versions also replayed deeper records. Likewise, a `+` at the root of a resource (`Sensor/+`) now receives retained messages for its direct children only; earlier versions sent one for every record. A client that relied on the empty start can subscribe with retain handling 2 to skip the retained messages. See [Topics and Wildcards](/reference/v5/mqtt/overview#topics-and-wildcards).
