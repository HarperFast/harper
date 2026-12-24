---
section: 'Replication'
---

### Resumed Replication Keeps No Duplicate Blob Files

When replication resumed after a restart or reconnect, the receiving node saved the blobs of records it already had to new files, then skipped those records and left the files on disk. Each resume added one unused file per blob in the re-sent records. The receiving node now removes such a file once its record is skipped and the file has finished saving; a file whose save failed goes later, after [`storage.blobRetention`](/reference/v5/database/storage-tuning#storageblobretention) ([harper#5397](https://github.com/HarperFast/harper/pull/5397)).

Files left behind by earlier releases are not removed by upgrading. To reclaim them, send `{ "operation": "cleanup_orphan_blobs", "database": "data" }` to each replicating node, once for each replicated database. Run it while the node is neither receiving replicated blobs nor accepting blob writes: the scan can remove a file whose record is not committed yet. A node that stops while it is still receiving or removing such files can also leave some for that operation.
