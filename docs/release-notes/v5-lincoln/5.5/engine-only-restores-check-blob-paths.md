---
section: 'Backups'
---

### Restoring a Backup Made with `exclude_blobs` Checks the Blob Paths First

A backup or `get_backup` archive made with `exclude_blobs` now records how many blob paths its database had. `restore_backup` with `allow_engine_only=true` refuses one, before anything is replaced, when the instance has fewer [`storage.blobPaths`](/reference/v5/configuration/options#storage) entries than that; add the missing entries and restore again. Before, restoring such a managed backup replaced the database and then failed on the first record stored under a blob path the instance lacked, and restoring such an archive failed its proof without saying why. A backup made before v5.5.0 records no count and is restored as before, and the count may not cover a blob path removed from the source's configuration before the backup was made: restoring a managed backup with a record under such a path still replaces the database before failing. Reading a record whose blob is stored under a blob path the instance no longer has now fails with an error that names the blob path index instead of a `TypeError` ([harper#4442](https://github.com/HarperFast/harper/pull/4442)).
