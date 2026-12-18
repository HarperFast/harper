---
section: 'Storage'
---

### Retried Writes Keep the Blobs Their History References

On an audited RocksDB table, a write carrying a blob could lose that blob's file when a conflict retry skipped the write: an out-of-order patch whose fields a newer write had already overwritten, or a cache fill that lost a race to a newer write. The write's audit entry was still committed, so reading that history entry, or replaying it to another node, failed with `Blob was discarded`. The blob is now kept for as long as its audit entry is. A file that was already deleted before upgrading cannot be recovered; the affected history entry still fails to read its blob ([harper#3376](https://github.com/HarperFast/harper/issues/3376)).
