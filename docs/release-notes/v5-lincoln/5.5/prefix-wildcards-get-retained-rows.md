---
section: 'Upgrade Notes'
---

### Prefix Wildcard Subscriptions Receive Retained Rows

An MQTT subscription to a wildcard under a path, such as `Sensor/plant/#` or `Sensor/plant/+`, now receives the current value of each matching record as a retained message when it subscribes, as `Sensor/#` already did. Earlier versions sent none for these topics, so a client showed no data until a record changed. A Server-Sent Events or WebSocket subscription to a path collection (`/Sensor/plant/`) also receives those records, and receives them again after a bulk copy reloads the table. A `+` subscription that resumes from a `startTime` replays only direct children, as its live updates do; earlier versions also replayed deeper records. A client that relied on the empty start can subscribe with retain handling 2 to skip the retained messages. See [Topics and Wildcards](/reference/v5/mqtt/overview#topics-and-wildcards).
