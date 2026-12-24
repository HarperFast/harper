---
section: 'Backups'
---

### Archive Restores Charge a Storage Quota Only for What Its Report Missed

Where a storage quota limits the instance, as on Fabric, an archive restore admits an upload against the quota's last usage report less what archive restores wrote since. An archive that report measured partway through its extraction is now charged in full less what Harper can show it had written before the measurement, so the next upload is no longer refused with 507 for most of the space the report already counted. The files an extracted archive leaves behind when removing it fails are now charged until they are removed or a report counts them. A 507 refusal made before the upload is read now says that it compared the archive's length as sent, framing included; an uncompressed archive of many small files may need to be sent gzip-compressed ([harper#5605](https://github.com/HarperFast/harper/issues/5605), [restoring a `get_backup` archive](/reference/v5/backups/operations#space-and-one-upload-at-a-time)).
