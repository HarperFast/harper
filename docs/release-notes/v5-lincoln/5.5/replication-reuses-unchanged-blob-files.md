---
section: Replication
---

### Replication reuses unchanged blob files

Once a peer confirms it saved a blob larger than 256 KB, subsequent updates can reuse that file when the blob is unchanged. Smaller blobs are sent with every update, as before. This cuts repeated transfers and disk writes during deployments and other full-record updates. A replicated deployment keeps its payload available during preparation, and reconnecting after an interrupted transfer can repair the payload file in place. After a dropped link, a record with more than one blob can still keep an unreadable blob on the receiver ([harper#4943](https://github.com/HarperFast/harper/issues/4943)). [harper#5460](https://github.com/HarperFast/harper/issues/5460), [harper#5459](https://github.com/HarperFast/harper/issues/5459), [harper#5066](https://github.com/HarperFast/harper/issues/5066).

On LMDB, a transaction that writes a blob whose file has been deleted since it read the blob, for example because another worker evicted the row, now fails with a retryable 503 (`BLOB_RECLAMATION_BUSY`) and stores nothing in that database. It used to return 200 and store a record with an unreadable blob. Read the record again, or supply the blob's data, before retrying. RocksDB is not affected.
