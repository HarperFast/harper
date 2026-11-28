---
section: Performance
---

### Long Reads Pause on a Time Budget Instead of Every Row

An asynchronous scan (a Resource API `search`, a REST query, the operations API's `search_by_value`, `search_by_conditions`, `search_by_hash`, `sql` and `get_analytics`) no longer gives up the event loop after every row. It pauses once about 2 ms of continuous work has passed, so primary-key, filtered and full-table scans run several times faster. On Harper's main thread, which serves the operations API's domain socket and also runs analytics and answers the metrics scrape, these reads and the JSON encoding of their results now pause the same way, rather than holding the thread for tens or hundreds of milliseconds. A step that runs as one call over every row still holds it: an in-memory sort (an `ORDER BY` or `sort` on an attribute without an index), the legacy SQL engine's evaluation of joins, grouping and ordering, and MessagePack or CBOR encoding of an array result. With rows no longer taking a turn each, a `Prefer: count=exact` request finishes its exact count within its time limit for more queries.
