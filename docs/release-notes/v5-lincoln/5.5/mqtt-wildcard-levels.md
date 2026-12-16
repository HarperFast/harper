---
section: 'Subscriptions'
---

### Mid-Level `+` Topics Are Delivered by Pattern

An MQTT subscription to a table whose topic has a `+` followed by another level (`Sensor/plant/+/temp`, `Sensor/+/<device>`, `Sensor/plant/+/#`) is handed only the records it matches. Its cost grows with the number of topic shapes under the same prefix (which levels are `+`), no longer with the number of such subscriptions: at 10,000 sessions each on its own `Sensor/site/+/m<i>`, a published message costs about 23 µs of CPU instead of 2.9 ms. A resource that overrides `subscribe()` is delivered as before.
