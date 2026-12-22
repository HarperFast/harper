---
section: 'Backups'
---

### Restores Refuse Existing LMDB Targets

`restore_backup` now refuses a target with an existing sibling LMDB `.mdb` file with status code 409, including a database with no tables, instead of creating a RocksDB directory alongside it. This applies to online, `on_restart`, and offline restores of a managed backup; a new restore of a `get_backup` archive still refuses an LMDB target with status code 400. `resume: true` returns 404 when there is no restart restore or interrupted archive restore to resume, even with an LMDB sibling; one that can be resumed returns 409 while the LMDB file is there. See [restore_backup](/reference/v5/backups/operations#restore_backup).
