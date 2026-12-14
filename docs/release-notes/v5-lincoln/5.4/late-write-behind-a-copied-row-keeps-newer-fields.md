---
section: 'Replication'
---

### A Late Write No Longer Overwrites Newer Fields of a Copied Row

On an audited table, a replicated write that arrived after a newer version of its record was merged using the record's audit history. When that history did not cover every newer write, the late write replaced newer field values with its own, along with their index entries and file-backed blobs, while the record kept its newer version. A later delivery of the correct values was then skipped as a duplicate, so the node kept the wrong values. This happened when the row had arrived by a full copy from another node, which writes no audit entry on RocksDB, when more than 1,000 newer writes to the record separated it from the late write, and when an audit entry was missing.

In those cases a late patch, or a late full replacement that is older than a newer patch of the record, now applies its increments, except to a field a known newer write assigned, and sets the fields the record does not have, and no longer assigns a value to a field the record already holds. That field keeps its value even where no newer write had set it, because the history that would show this is not available. Such a write is still logged and replicated. As before, a late full replacement with no newer patch to merge under is discarded. A record that an earlier version already overwrote keeps those values until the field is next written.
