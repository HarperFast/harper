---
section: Storage
---

### Aborted Blob Receives Fail Active Reads

If replication aborts before a blob is fully received, a stream that is reading it now fails instead of ending early. The error is retryable unless the source reported the blob permanently unavailable. An HTTP response whose body has already begun ends with a connection error. Replication peers can retry the blob transfer.
