---
section: 'Backups'
order: 31
---

### Peers Added After an Online Restore Replicate Without a Restart

From v5.4.4, a replication peer added with `add_node` after an online `restore_backup` or `restore_backup_archive` replicates the restored database. Before, every replication connection for that database closed with "Database not open" and nothing replicated until Harper restarted, also after a restore that failed and left the database unchanged. See [restoring in a replicated cluster](/learn/administration/backup-and-recovery#restoring-in-a-replicated-cluster).
