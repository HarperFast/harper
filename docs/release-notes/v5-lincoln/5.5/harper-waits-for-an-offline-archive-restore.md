---
section: 'Backups'
---

### Harper Does Not Start During an Offline Archive Restore

Starting Harper while `harper restore_backup file=<archive>` runs with Harper stopped no longer removes the archive the restore has extracted, which failed the restore. Harper now exits with an error naming the database being restored and the restore's process id, and the restore finishes. A restore whose process died does not hold Harper back, and the next start removes what it extracted ([harper#5610](https://github.com/HarperFast/harper/issues/5610)).
