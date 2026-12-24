---
section: 'Backups'
---

### A Refused Archive Restore Is Always Answered

A `get_backup` archive that `restore_backup` refused partway could leave the restore hanging. The upload was never answered, or the job stayed in progress, and every later archive restore on the instance, of any database, was refused with status code 409 until Harper restarted. It happened when Harper had already received the rest of the archive, for example when space ran out near its end. The refusal is now reported, and the next archive restore can start.

An archive must be a `.tar` or a `.tar.gz`, the forms `get_backup` writes. One compressed another way, or more than once, is refused. See [restoring a `get_backup` archive](/reference/v5/backups/operations#restoring-a-get_backup-archive).
