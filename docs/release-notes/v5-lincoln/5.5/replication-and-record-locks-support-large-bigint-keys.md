---
section: Replication
---

### Replication and Cluster Record Locks Support BigInt Primary Keys Beyond 64 Bits

Replicated tables with `BigInt @primaryKey` values outside the 64-bit integer range (such as `2^70 + 1` or `-(2^64 + 1)`) previously failed to encode on the replication wire and in record-lock control entries. Full-copy cursor finalization could stall in copy mode, reconnects after a persisted copy cursor closed with code 1011, record retrieval (`GET_RECORD`) and blob repair failed, and cross-node `table.lock()` delegations returned 503 or failed to release. Both encoders now enable msgpackr's BigInt extension, matching table storage and decoding. During a rolling upgrade, each node that sends replication frames or lock releases for such keys needs the updated build; nodes already stuck on a persisted copy cursor recover automatically after upgrading without clearing their cursors.
