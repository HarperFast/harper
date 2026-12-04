---
section: 'Upgrade Notes'
---

### A `+` Before a `#` Needs a Topic Level of Its Own

A `+` that comes before a `#` in an MQTT topic filter now needs a topic level of its own, as the MQTT specification requires: `Sensor/plant/+/+/#` delivers `Sensor/plant/a/b` and every record under it, but no longer `Sensor/plant/a`, which earlier versions delivered. A client that relied on that should subscribe to `Sensor/plant/+/#`, which matches both. Filters without a `#` match as before.

A durable (QoS 1 or 2) session on such a filter, saved by an earlier version and resumed after the upgrade, can skip messages it had not yet acknowledged from a transaction that also held a record with too few levels. See [Topics and Wildcards](/reference/v5/mqtt/overview#topics-and-wildcards).
