---
section: 'Replication'
---

### A Blob the Source Cannot Send Is Backfilled From a Peer

When a replication source reports that it can no longer send a record's blob (the file was superseded and reclaimed before the peer fetched it), the receiver used to commit the record with a dangling blob reference and leave it for `repair_blob_data`. It now asks the database's other connected peers for the bytes once the record commits, and streams them into the record's existing file when a peer holds the same version of the record from the same origin. The backfill is best-effort: it covers records with one file-backed blob, makes a bounded number of attempts, and keeps no state across a restart; a record it could not heal stays as before, for `repair_blob_data`.

`repair_blob_data` streams a peer's bytes into the record's existing file under the same identity check, instead of saving them under a new file the record never referenced. Like the backfill, it heals only records with one file-backed blob; a record with several is reported as not repairable in place. It still runs on the main thread, where a multi-worker instance has no peer connections ([harper#4831](https://github.com/HarperFast/harper/issues/4831)).

A blob file repaired in place is no longer removed by a deletion that was queued for its path before the repair. See [harper#2134](https://github.com/HarperFast/harper/issues/2134).
