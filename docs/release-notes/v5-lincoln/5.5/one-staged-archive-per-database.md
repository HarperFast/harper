---
section: 'Backups'
---

### One Extracted Archive per Database, Removed When Its Restore Cannot Run

An archive for a database whose earlier archive is already extracted and waiting for its restore job is now refused before any of it is read, naming that job, rather than extracted in full and refused when its own job runs. An upload is refused with 409; a pull's job ends in `ERROR`. An extracted archive is now removed without a restart when the thread that received it, or the restore job's worker, exits before the restore claims the database. An offline restore killed while clearing an abandoned extraction no longer leaves later archive restores refused with 409 until the next server start ([harper#4438](https://github.com/HarperFast/harper/issues/4438)).
