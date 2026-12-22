---
section: 'Backups'
---

### Restart Archive Restores Check Their Blob Paths Before the Pre-Restore Backup

`restore_backup` with a `get_backup` archive and `on_restart: true` now checks, before it takes the pre-restore backup, that the database directory and blob roots the archive was extracted for are still where `storage.path` and [`storage.blobPaths`](/reference/v5/configuration/options#storage) place them. When one has moved, the restore stops at once and its job ends in `ERROR`, with nothing backed up or replaced; put the setting back, then run `restore_backup` with `resume: true`. An archive made with `exclude_blobs` installs no blob roots, so only its database directory is compared. Before, a `storage.blobPaths` change that kept the same number of paths let the startup back up the new blob root and then refuse the swap. Once the setting was put back and the restore resumed, it replaced the original blob root and kept that pre-restore backup, which did not hold its files. See [failed attempts](/reference/v5/backups/operations#failed-attempts) ([harper#5614](https://github.com/HarperFast/harper/issues/5614)).
