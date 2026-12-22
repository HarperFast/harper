---
section: Replication
---

### Replicated Messages Arrive Once on Tables That Evict Records

On a RocksDB table that evicts or expires records, or keeps no audit log, a replicated MQTT message that a peer re-sent after a restart was delivered a second time until the transaction log files from before the restart were purged. Harper now recognises such a message by its log entry when that entry was written since the process opened the log, including when the topic's record was evicted or recreated by an earlier replayed write. This applies with abort markers on, the default. A message is still delivered again when its only log entry was written before the restart, or when an earlier entry at the same log key hides the newer one; delivering again never drops a message ([harper#5380](https://github.com/HarperFast/harper/pull/5380)).
