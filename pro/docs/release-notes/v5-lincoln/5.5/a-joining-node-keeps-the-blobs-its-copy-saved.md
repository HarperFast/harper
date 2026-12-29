---
section: 'Replication'
---

### A Node Joining by Base Copy Keeps the Blobs Its Copy Saved

After a base copy walks its tables, the source replays the writes that committed while it walked. A write already copied by the walk used to be saved a second time on the joining node, and if that second save failed, nothing sent it again: the record answered `503` for good while the copy reported complete. The joining node now recognizes the replayed write as the record it already holds and keeps the blob it saved. On RocksDB, when the blob of a newer write from the copying source cannot be saved after the copy finishes, the route holds its position so the next reconnect sends that write again; where that reconnect would resume past it and the connection is still open, the route records a replication hole instead, so it no longer reports that history as complete.
