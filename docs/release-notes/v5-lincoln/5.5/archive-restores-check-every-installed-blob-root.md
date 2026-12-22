---
section: 'Backups'
---

### Archive Restores Check Every Blob Root They Installed

After `restore_backup` with a `get_backup` archive renames the extracted files into place, it now checks that the database directory and each blob root it installed is the directory it proved, not only that the database opens as the one it proved. A blob root left on its previous files fails the restore before it is published, with the database blocked, and `resume=true` finishes it. The check reads only file metadata, so it does not lengthen the outage for a larger database. See [restoring a `get_backup` archive](/reference/v5/backups/operations#what-it-checks-and-when-the-database-is-replaced) ([harper#4434](https://github.com/HarperFast/harper/issues/4434)).
