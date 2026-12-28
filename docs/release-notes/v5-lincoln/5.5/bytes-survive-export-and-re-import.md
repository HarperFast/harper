---
section: 'Upgrade Notes'
---

### Bytes Survive Export and Re-Import

`export_local` and `export_to_s3` now write a `Bytes` value as `{"$base64": "..."}` in JSON and CSV. Before, a `Buffer` was written as `{"type":"Buffer","data":[...]}` and a `Uint8Array` as a numeric-keyed object, and neither loaded back as bytes ([harper#1467](https://github.com/HarperFast/harper/issues/1467)). Every write to a `Bytes` attribute now decodes the `$base64` form and also the two older forms, so exports written by earlier versions load too. A string written to a `Bytes` attribute is still stored as its UTF-8 bytes. Tools that read export files and expect the old shapes need to read `$base64` instead. See [Bytes in JSON and CSV](/reference/v5/database/schema#bytes-in-json-and-csv).
