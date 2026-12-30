---
section: 'Resource API'
---

### Caching Table Fetches Can Time Out and Share Their Failures

From v5.4.7, a fetch from a caching table's source can have a timeout, set in seconds with the `timeout` option of [`sourcedFrom`](/reference/v5/resources/resource-api#sourcedfromresource-options). In v5.4 it is off unless you set it: without one, a source that never answers still leaves its requests waiting.

- **When a timeout passes**, the requests waiting on the same fetch in that worker thread fail with `504`, as does the request that started it unless it already has its record. Under `stale-if-error` they receive the stale record instead.
- **An answer that arrives later** is still cached, unless the cached record it would refresh changed meanwhile or a newer version was cached.
- **A request waiting on fetches it cannot share**, such as one in another worker thread or one that ended in a 401 or 403, stops waiting after `timeout` in total. A fetch it starts or joins before then has a full `timeout`, so such a request can take up to twice `timeout`.

When a fetch fails, with or without a timeout, the requests waiting on it in the same worker thread now receive its error instead of each calling the source again, so a burst of reads from a failing origin makes one origin call per worker thread. Previously only a thrown 404 or 410 was shared ([#1398](https://github.com/HarperFast/harper/issues/1398)). These failures are not shared:

- a 401 or 403, since the source may have forwarded one requester's credentials: each waiting request calls the source with its own, in turn
- a failure whose source set `noCacheStore` before throwing or threw a `Response`, or whose starting request was aborted

A `stale-if-error` request also recognizes a 500, 502, 503 or 504 `Error` that carries its status as `status` rather than `statusCode`.
