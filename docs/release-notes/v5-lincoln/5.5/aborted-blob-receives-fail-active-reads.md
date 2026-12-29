---
section: Storage
---

### Aborted Blob Receives Fail Active Reads

If replication aborts while a blob is being read, the active stream fails with a retryable error. An HTTP response whose body has already begun ends with a connection error. Replication peers can retry the blob transfer.
