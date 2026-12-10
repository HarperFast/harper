---
section: Storage
---

### RocksDB Block Cache on Hosts Without a Memory Limit

On a host with no memory limit, which includes every macOS machine, Harper sized the RocksDB block cache at 0, which disables it, and left the write-buffer manager off. Node.js reports an absent limit as `0`, and Harper read that as the limit. The block cache now defaults to 25% of total memory on such hosts, and the write-buffer manager to a third of that, as documented. Resident memory rises accordingly after upgrading; set `storage.rocks.blockCacheSize` and `storage.rocks.writeBufferManagerSize` to cap it. Hosts with a memory limit, such as containers, are unchanged. [RocksDB Memory](/reference/v5/database/storage-tuning#rocksdb-memory)
