---
section: 'Backups'
---

### Pulling a Restore Archive from a URL, S3 or Azure

`restore_backup_archive` takes a `source` in place of an uploaded archive, and the restore job fetches the `get_backup` archive from it: an `https:` URL (a presigned S3 or Azure SAS URL included), an S3 bucket (or an S3-compatible store) with an access key, or an Azure Blob Storage container with an account key or a SAS. From the CLI: `harper restore_backup database=data source=s3://backups/data.tar.gz region=us-east-1`, with the keys in `HARPER_SOURCE_*` environment variables. Harper never writes the source's credentials to the job, the restore's records, the log or the CLI's output; it records only a description of the source, and what the archive itself contains, as for an upload. Fetches connect only to public addresses unless `storage.restorePull.allowPrivateNetworks` is set, and are bounded by `storage.restorePull.timeout` and `idleTimeout`. A failed fetch is not retried: send the restore again. See [from a URL, S3 or Azure](/reference/v5/backups/operations#from-a-url-s3-or-azure) ([harper#2639](https://github.com/HarperFast/harper/issues/2639)).
