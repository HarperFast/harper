---
section: 'Resource API'
---

### Incremental Writes Through a Caching Table Keep the Source's Record Intact

An HTTP `PATCH`, `Table.patch()`, a saved `update()` or a SQL `UPDATE` on a table with a [write-through source](/reference/v5/resources/resource-api#write-through-caching) could damage the record at the source or leave a wrong record in the cache:

- With a source that defines `put` and no `patch`, Harper merges the change into the whole record and calls `put`. It merged into whatever the cache held, so a write to a record that was not cached, was invalidated, or had expired put a partial or out-of-date record to the source. Fields and Blobs the change did not name were removed, or a newer version at the source was replaced by an older one. Harper now reads the record from the source first in those cases, waiting for it even where `allowStaleWhileRevalidate` would serve the cached record, and the write fails without calling `put` if that read fails.
- With a source that defines `put` and no `patch`, two incremental writes to one cached record made at the same time were each merged into the same cached record. The second `put` removed the first write's fields at the source, and both requests succeeded. Harper now applies such writes one at a time on a node: a write that finds another in progress, or one that has reached the source and is not in the cache yet, is merged into the record read from the source. A write that is not committed after its `put` succeeded leaves the cache entry invalidated. When a write commits while the cache keeps a copy with a later version, Harper tries to invalidate that copy before the write completes. The [reference](/reference/v5/resources/resource-api#write-through-caching) lists the exceptions.
- With a source that defines `patch`, a write to a record that was not cached left the change alone as the cached record, and a write to an expired record left the expired record with the change applied. The cache entry is now left invalidated, so the next read loads the record from the source; a read that was already loading it can still store the version from before the write. Subscribers receive an `invalidate` event for such a write instead of a `patch` event. The same holds for a write whose `put` was merged into a record read from the source, and for one made with `Cache-Control: no-cache`.
- A source that extends `Resource` and defines `get` and `put` and no `patch` refused incremental writes with `405`. They now go through `put`. A `Resource` subclass that defines neither `patch` nor `put`, or `put` and neither `patch` nor `get`, still refuses them with `405`.

A record already damaged at the source is not repaired; write it again in full.
