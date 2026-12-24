---
section: 'Storage'
---

### Replaced Blob Files Are Reclaimed

A blob file whose record is replaced or deleted is removed from disk once [`storage.blobRetention`](/reference/v5/database/storage-tuning#storageblobretention) has passed. That removal was dropped, and never retried, when another write stored or kept a different blob file inside the retention window and the two files shared one of 4096 internal slots. The file then stayed on disk until `cleanup_orphan_blobs` ran. On a busy table about 1% of replaced files were left behind, and the share grew with the write rate. A write now cancels the removal only of the file it references ([#5309](https://github.com/HarperFast/harper/issues/5309)). A replaced file is still left for `cleanup_orphan_blobs` when Harper cannot track references to it while it waits.

Files left behind by earlier releases are not removed by upgrading. Run `cleanup_orphan_blobs` once on each node to reclaim them; a file that a retained audit entry still references is removed only after that entry expires.
