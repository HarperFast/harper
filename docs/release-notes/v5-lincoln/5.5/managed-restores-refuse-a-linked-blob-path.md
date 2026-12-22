---
section: 'Backups'
---

### Managed Restores Refuse a Linked Blob Path

`restore_backup` of a managed backup with blobs now refuses, with status code 409 and before anything is replaced, a blob path (`<storage.blobPaths entry>/<database>`) that is a symbolic link (on Windows, a junction), naming the link and its target. Before, the restore removed the link and wrote the restored blobs into a new directory in its place, on the filesystem holding the link, and reported success. The old blob files stayed in the directory the link pointed to, with nothing referring to them. A link whose target is gone, as when its volume was lost, is refused too, as an archive restore refuses it. A database directory that is a symbolic link is still restored into the directory it points to, but a link there whose target is gone is now refused up front. Before, the restore failed after it had begun replacing the database, which left it blocked. Replace a linked blob path with the directory itself, or remove a link whose target is gone, then restore again. See [what a restore checks](/reference/v5/backups/operations#what-a-restore-checks) ([harper#5613](https://github.com/HarperFast/harper/issues/5613)).
