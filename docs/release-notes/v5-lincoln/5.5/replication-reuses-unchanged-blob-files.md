---
section: Replication
---

### Replication reuses unchanged blob files

Once a peer confirms it saved a blob, subsequent updates can reuse that file when the blob is unchanged. This cuts repeated transfers and disk writes during deployments and other full-record updates. A replicated deployment keeps its payload available during preparation, and reconnecting after an interrupted transfer can repair the payload file in place. After a dropped link, a record with more than one blob can still keep an unreadable blob on the receiver ([harper#4943](https://github.com/HarperFast/harper/issues/4943)). [harper#5460](https://github.com/HarperFast/harper/issues/5460), [harper#5459](https://github.com/HarperFast/harper/issues/5459), [harper#5066](https://github.com/HarperFast/harper/issues/5066).
