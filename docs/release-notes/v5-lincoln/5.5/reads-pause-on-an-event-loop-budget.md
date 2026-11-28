---
section: Performance
---

### Long Reads Pause on a Time Budget Instead of Every Row

An asynchronous scan (a Resource API `search`, a REST query, the operations API's `search_by_value`, `search_by_conditions`, `search_by_hash`, `sql` and `get_analytics`) no longer gives up the event loop after every row. It pauses once about 2 ms of continuous work has passed. Primary-key, filtered and full-table scans run several times faster, and an operations-API read over the domain socket no longer holds Harper's main thread, which also runs analytics and answers the metrics scrape, for tens or hundreds of milliseconds at a time. An in-memory sort (an `ORDER BY` or `sort` on an attribute without an index) still runs as one step. With rows no longer taking a turn each, a `Prefer: count=exact` request finishes its exact count within its time limit for more queries.
