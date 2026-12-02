---
section: 'Storage'
---

### New Tables Use Store Names 5.2 Can Read

On RocksDB, a table first created from this release on uses store names that Harper 5.2.15 can read, so a 5.2 install no longer opens it as empty, and writes made there are no longer lost when you upgrade again. Tables first created on 5.3, and tables recreated after a drop, still use names 5.2.15 cannot read. This is store-name compatibility only: it does not make a downgrade safe ([harper#3118](https://github.com/HarperFast/harper/pull/3118)).
