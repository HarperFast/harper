---
section: 'Backups'
---

### Restore Reruns Keep and Release Backup Protection Correctly

An interrupted restore keeps the backup it was using protected from `delete_backup` and `purge_backups` until a restore of that database succeeds. Three cases now behave as documented:

- A rerun with `immutable_source=true` kept no record of the backups earlier attempts were protecting. They stayed protected while the database was blocked, but a successful restore no longer removed their protection, so one of them could become protected again later, and `delete_backup` and `purge_backups` failed with status code 409 the next time a restore of that database stopped. The rerun now keeps them protected, and when a rerun succeeds Harper removes their protection. If a protection file cannot be removed, for example on a read-only repository, Harper logs an error and that backup is protected again while a later restore of the database is running or stopped.
- The same applied to a rerun over a restore that was recorded but stopped before it replaced anything.
- A restore over a database whose `drop_database` did not finish failed with a 409 saying a restore, drop or open held its lock and to retry once that finished, which never helped. It now says the drop is incomplete and to retry `drop_database` first.

`restore_backup` with `target_database` now also refuses a target whose blob paths hold files the restore would replace, as it already refused a target directory that was not empty ([harper#4164](https://github.com/HarperFast/harper/issues/4164)).
