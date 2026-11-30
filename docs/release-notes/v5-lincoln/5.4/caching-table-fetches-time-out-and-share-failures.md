---
section: 'Resource API'
---

### Caching Table Fetches Time Out and Share Their Failures

A fetch from a caching table's source now has a timeout, 30 seconds by default, set with the `timeout` option of [`sourcedFrom`](/reference/v5/resources/resource-api#sourcedfromresource-options) (`0` for none). When it passes, the requests waiting on the same fetch in that worker thread fail with `504`, as does the request that started it unless it already has its record, or receive the stale record under `stale-if-error`. An answer that arrives later is still cached; otherwise the next request starts a new fetch. A source whose fetches can take longer than 30 seconds needs a larger `timeout`. When a fetch fails, the requests waiting on it now receive its error, whatever its status, instead of each calling the source again (unless the source opted out of the cache or threw a `Response`), so a burst of reads from a failing origin makes one origin call. A `stale-if-error` request also recognizes a 500, 502, 503 or 504 `Error` that carries its status as `status` rather than `statusCode`. Previously only a thrown 404 or 410 was shared, and a source that never answered left its requests waiting indefinitely ([#1398](https://github.com/HarperFast/harper/issues/1398)).
