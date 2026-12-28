---
section: 'Backups'
---

### Archive Restores Refuse a Symbolic Link Where They Install

`restore_backup` with a `get_backup` archive now refuses, with status code 409, a database directory or blob root it would replace that is a symbolic link (on Windows, a junction), naming the link and its target. A linked database directory is refused before the archive is read, a linked blob root once the archive shows it carries blobs, and both again before anything is replaced. An archive made with `exclude_blobs` keeps the blob roots as they are, so a linked blob root does not refuse it. Before, a link whose target was gone, as when its volume was lost, passed those checks, and the restore failed after it had already replaced the database directory, leaving the database blocked until the link was removed. A link to a directory on the same filesystem was replaced by a new directory, leaving the old files in the directory it pointed to. Replace the link with the directory itself, then restore again or resume. See [restoring a `get_backup` archive](/reference/v5/backups/operations#what-it-checks-and-when-the-database-is-replaced) ([harper#5606](https://github.com/HarperFast/harper/issues/5606)).
