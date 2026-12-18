---
section: Replication
---

### Replication reuses unchanged blob files

Updated peers reuse a saved blob when a record update leaves that blob unchanged. This cuts repeated transfers and disk writes during deployments and other full-record updates. A replicated deployment keeps its payload available during preparation, and reconnecting after an interrupted transfer can repair the payload file in place. [harper#5460](https://github.com/HarperFast/harper/issues/5460), [harper#5459](https://github.com/HarperFast/harper/issues/5459), [harper#5066](https://github.com/HarperFast/harper/issues/5066).
