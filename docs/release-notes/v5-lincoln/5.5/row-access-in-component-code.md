---
section: Security
---

### Row access in component code

[`Table.rowAccessFor()`](/reference/v5/database/schema#checking-rows-in-code) binds a table's `@rowAccess` rules to a principal. It says whether the principal may read or write a row a component already holds, and gives a key that principals bound to the same rows share.
