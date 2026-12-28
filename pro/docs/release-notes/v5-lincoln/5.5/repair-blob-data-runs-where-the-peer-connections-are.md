---
section: 'Replication'
order: 60
---

### `repair_blob_data` Repairs Blobs on Multi-Worker Instances

`repair_blob_data` used to repair nothing on an instance with worker threads, reporting `noConnection: 1`, because it ran on the main thread while the peer connections live on the workers. It now runs on each worker that holds one of the database's peer subscriptions, one worker at a time, and writes the fetched bytes into the file the stored record already references, so the record reads correctly afterwards. A peer's copy is used only when it has the stored version and origin; otherwise the stored file is left alone. Peers running 5.4 or older do not report a record's origin, so in a mixed-version cluster only upgraded peers can supply repairs; the log names any peer that cannot. A peer that does not answer within 60 s is skipped for the rest of the sweep. Watch the log for `Blob repair finished for <database>` with its `checked`, `repaired` and `failed` totals (single-thread instances log `Blob repair complete`); `incomplete: true` means a worker stopped mid-pass, so run the sweep again. A file replaced while it was being repaired is left for `cleanup_orphan_blobs`. Only one sweep runs per database: a second `repair_blob_data` for the same database while one is running gets a 409. See [harper#4831](https://github.com/HarperFast/harper/issues/4831).
