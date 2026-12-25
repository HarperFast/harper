---
section: 'Backups'
---

### Restart Archive Restores Check Their Blob Paths Before the Pre-Restore Backup

`restore_backup` with a `get_backup` archive and `on_restart: true` now checks, before it takes the pre-restore backup, that the blob roots the archive was extracted for are still where [`storage.blobPaths`](/reference/v5/configuration/options#storage) places them. When one has moved, the restore stops at once and its job ends in `ERROR`; that attempt backs up and replaces nothing. Put the setting back, then run `restore_backup` with `resume: true`. An archive made with `exclude_blobs` installs no blob roots, so this check does not apply to it. Before, a `storage.blobPaths` change that kept the same number of paths let the startup back up the new blob root and then refuse the swap. Once the setting was put back and the restore resumed, it replaced the original blob root and kept that pre-restore backup, which did not hold its files. See [failed attempts](/reference/v5/backups/operations#failed-attempts) ([harper#5614](https://github.com/HarperFast/harper/issues/5614)).
