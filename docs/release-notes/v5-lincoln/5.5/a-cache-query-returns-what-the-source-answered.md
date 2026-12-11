---
section: Bug Fixes
---

A query on a caching table returns what the source answered for an expired or invalidated record, as a `get` does, even when that answer is itself already expired or still invalidated. Before, the query sent such a record back to the source without end, for example when an origin sent `Cache-Control: max-age=0` through the documented [per-record TTL pattern](/reference/v5/resources/resource-api#source-get--controlling-timestamp-and-expiration), or when the resident node of a sharded or replicated table answered with a record that was still invalidated. The query never finished, the origin received request after request, and Harper ran out of memory.
