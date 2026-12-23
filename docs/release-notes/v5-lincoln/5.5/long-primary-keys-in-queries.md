---
section: Querying
---

### Queries Find Primary Keys Longer Than 256 Characters

A query condition on a string primary key longer than 256 characters now finds the record. Before, an equality (such as `?id=<long key>`), a range (`ge`, `gt`, `le`, `lt`, `between`) or a `starts_with` condition on such a key returned nothing, although a `get()` by the same key found it. An equality, range or `starts_with` value too large to be a primary key at all now finds what its comparator admits (nothing, for equality and `starts_with`) instead of failing.
