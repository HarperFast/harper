---
section: Security
---

### Row access in component code

[`Table.rowAccessFor()`](/reference/v5/database/schema#checking-rows-in-code) binds a table's `@rowAccess` rules to a principal. It says whether the principal may read or write a row a component already holds, and gives a key that is the same only for principals bound to the same rows. A binding is for the request it was made in. It does not apply the role's permissions, and a call outside a request needs the request context passed to it.
