---
section: 'Backups'
---

### Sending a Backup Archive to S3 or Azure

`export_backup_archive` sends a database's `get_backup` archive to an object in Amazon S3, an S3-compatible store or Azure Blob Storage, as a background job. Harper streams the snapshot to the store in parts, so nothing is written to the node's disk and the archive does not pass through the caller, and the object does not exist until every byte has arrived: a failed or interrupted export leaves nothing that reads as a backup. The job's result reports the object's size and SHA-256, and `restore_backup_archive` restores from the same object. From the CLI: `harper export_backup_archive database=data destination=s3://backups/data.tar.gz region=us-east-1`, with the keys in `HARPER_DESTINATION_*` environment variables. On Amazon S3 and Azure a credential that can only write is enough, and Harper never writes it to the job, the log or the CLI's output. An existing object is not replaced unless the destination says `overwrite`. One export runs at a time, bounded by `storage.backupExport.timeout` and `idleTimeout`, and `get_job` shows its progress. RocksDB only. See [`export_backup_archive`](/reference/v5/backups/operations#export_backup_archive) ([harper#5578](https://github.com/HarperFast/harper/issues/5578)).
