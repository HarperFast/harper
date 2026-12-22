---
section: 'Replication'
---

### Replication Subscriptions Leave a Worker That Stops Yielding

When the worker thread hosting a node's outbound replication subscriptions stopped making progress on its event loop (a spin or a blocking native call, without exiting), replication to that peer stayed down until the process was restarted. The main thread detected the disconnect but only re-drove the subscription on the same pinned worker, which could never run it. A node now moves such a subscription onto another worker about 35 to 40 seconds after the owner goes silent, the same way it already recovers one whose worker exited, so replication resumes without an external restart. This needs another responsive worker to move to: with only one replication worker (for example `threads.count: 2` or `3`, whose default dedicated replication pool is one thread), a stalled owner has nowhere to move to, so the node stops re-driving it and recycles that worker instead (see "A Sole Replication Worker That Stops Yielding Is Recycled"). When the subscription does relocate off a stalled worker, `cluster_status` reports the diagnostic close code `100002` on the down connection, distinct from `100001` for one whose worker exited. See [harper#4923](https://github.com/HarperFast/harper/issues/4923).
