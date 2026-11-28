---
section: Performance
---

### Long Reads Pause on a Time Budget Instead of Every Row

An asynchronous scan (a Resource API `search`, a REST query, the operations API's `search_by_value`, `search_by_conditions`, `search_by_hash`, `sql` and `get_analytics`) no longer gives up the event loop after every row. It pauses once about 2 ms of continuous work has passed, so primary-key, filtered and full-table scans run several times faster. Loading and selecting the records, the JSON encoding of the results, and the SQL engines' merge, join and sort loops pause the same way, so a large read no longer holds its thread for tens or hundreds of milliseconds. That includes Harper's main thread, which serves the operations API's domain socket and also runs analytics and answers the metrics scrape. A step that runs as one call over every row still holds it: an in-memory sort (an `ORDER BY` or `sort` on an attribute without an index), the legacy SQL engine's evaluation of joins, grouping and ordering, MessagePack or CBOR encoding of an array result, the scan of a related table for a condition on one of its attributes, and the build side of a SQL hash join. With rows no longer taking a turn each, a `Prefer: count=exact` request finishes its exact count within its time limit for more queries.
