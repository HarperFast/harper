---
section: 'Backups'
---

### Peers Added After an Online Restore Replicate Without a Restart

A replication peer added with `add_node` after an online `restore_backup` or `restore_backup_archive` now replicates the restored database. Before, every replication connection for that database closed with "Database not open" and nothing replicated until Harper restarted, also after a restore that failed and left the database unchanged. See [restoring in a replicated cluster](/learn/administration/backup-and-recovery#restoring-in-a-replicated-cluster).
