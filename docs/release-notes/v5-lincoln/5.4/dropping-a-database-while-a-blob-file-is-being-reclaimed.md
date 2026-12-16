---
section: 'Storage'
---

### Dropping a Database While a Blob File Is Being Reclaimed

Dropping a database could fail with `Could not delete blob storage` when a blob file in it was removed at the same moment by the deferred cleanup of a replaced record or by an eviction. A file that is already gone no longer counts as a failure to delete it.
