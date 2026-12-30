---
section: 'Backups'
---

### Harper Does Not Start During an Offline Archive Restore

Starting Harper while `harper restore_backup file=<archive>`, or `harper restore_backup resume=true` of an interrupted archive restore, runs with Harper stopped no longer removes the archive the restore has extracted, which failed the restore. Harper now exits with an error naming the database being restored and the restore's process id, and the restore finishes. A restore whose process died does not hold Harper back. If it had not begun replacing the database, the next start removes what it extracted; if it had, that start keeps it for `resume=true`, or finishes the restore when only its cleanup was left ([harper#5610](https://github.com/HarperFast/harper/issues/5610), [harper#5615](https://github.com/HarperFast/harper/issues/5615)).
