---
section: 'Replication'
---

### A Sole Replication Worker That Stops Yielding Is Recycled

A node with a single dedicated replication worker (for example `threads.count: 2` or `3`) had nowhere to move its replication subscriptions when that worker's event loop stopped turning over, so replication stayed down until the process was restarted. The main thread now replaces such a worker once it has gone 120 seconds without reporting: it starts a fresh replication worker, the subscriptions move onto it as they do onto a responsive sibling, and the stalled thread is terminated without the node waiting for it to exit. A worker blocked inside native code may never exit; on Linux the replacement starts at once beside it, while on macOS and Windows it waits up to 10 seconds for the old thread to release its ports first. A node recycles at most one replication worker every 10 minutes, and each recycle counts toward the existing limit of 50 unexpected restarts per worker. Replication that runs on HTTP workers (`replication.threads: 0`) is never recycled this way, and neither is a worker using the uWebSockets.js backend. The log line `Recycling worker thread <id>` marks each recycle. See [harper#5189](https://github.com/HarperFast/harper/issues/5189).
