---
section: 'Storage'
---

### A Restart No Longer Reuses Blob File Ids

Harper finds the next blob file id at startup from the highest file in the database's blob storage directories. Once a database had allocated more than about 16.7 million blob file ids (`0x1000000`), those directories can have zero-padded names such as `000`, and the search did not follow them. While the newest blob was in such a directory, a restart started the counter below ids already in use, and the first blobs written afterwards overwrote the files of existing blobs. The search now follows the directories as they are named on disk ([#5186](https://github.com/HarperFast/harper/pull/5186)).
