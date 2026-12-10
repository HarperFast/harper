---
section: 'Backups'
---

### A Restore Proves Blobs Where It Wrote Them

A restore's separate process reads the configuration file for itself. When `storage.blobPaths` had been edited since the server started, a managed restore wrote the backup's blob files to the server's blob paths, then checked the records against the edited ones, and failed after replacing the database. It now checks them where it wrote them. A restore or backup verification also no longer fails to start its process when Harper was started with a Node option that takes its value as the next argument, such as `--max-old-space-size-percentage 50` ([harper#4165](https://github.com/HarperFast/harper/issues/4165)).
