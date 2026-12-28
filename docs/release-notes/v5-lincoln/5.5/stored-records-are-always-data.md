---
section: 'REST'
---

### A Stored Record Cannot Set Response Headers or Status

A record with an attribute named `headers` was served as an HTTP response object: its stored entries became response headers, replacing those set by Harper, the application or `http.securityHeaders`; its `status`, `data` and `body` attributes became the response status and body; and a `headers` value that was a string or an array made the read fail with `500`. REST now returns such a record whole, as data, in every response format, for `HEAD`, conditional and `select` reads, and when a resource returns what `super.get()` gave it. A record with a `contentType` string and text or binary `data`, or an attribute with both read by itself, is still [served as that content](/reference/v5/rest/content-types#storing-arbitrary-content-types).

Values your code builds are unchanged: `{ status, headers, data }`, a `Response`, and a copy of a record that has `headers` are still responses. A resource that relied on a record's own `headers` attribute, or on assigning `this.headers` on a table record, to send HTTP headers must now set `context.responseHeaders` or return `{ status, headers, data }`.

A caching table whose source is application code with a `get` method keeps the earlier rule for its rows, because the source may have returned a response whose headers Harper replays. That includes rows written directly to such a table. A `get` that returns `this` from such a table now sends the cached headers too; earlier versions sent only the cached status. See [Returning a Stored Record](/reference/v5/resources/resource-api#returning-a-stored-record) ([harper#5728](https://github.com/HarperFast/harper/issues/5728)).
