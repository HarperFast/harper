---
section: Bug Fixes
---

A query on a caching table loads each expired or invalidated record from its source at most once and returns what the source answered, as a `get` does. Before, when the source answered with a record that was already expired, for example an origin sending `Cache-Control: max-age=0` through the documented [per-record TTL pattern](/reference/v5/resources/resource-api#source-get--controlling-timestamp-and-expiration), the query loaded the record again without end, sending requests to the origin until Harper ran out of memory. A sharded or replicated table whose resident node answered with a record that was still invalidated did the same.
