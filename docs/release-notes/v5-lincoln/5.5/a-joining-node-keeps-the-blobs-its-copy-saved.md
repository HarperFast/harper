---
section: Replication
---

### A Node Joining by Base Copy Keeps the Blobs Its Copy Saved

After a base copy walks its tables, the source replays the writes that committed while it walked. A write already copied by the walk used to be saved a second time on the joining node, and if that second save failed, nothing sent it again: the record answered `503` for good while the copy reported complete. The joining node now recognizes the replayed write as the record it already holds and keeps the blob it saved. On RocksDB, a newer write from the copying source whose blob cannot be saved after the copy finishes is sent again by the next reconnect; where that reconnect would resume past it, it is recorded as a replication hole for that route instead, so the route no longer reports that history as complete.
