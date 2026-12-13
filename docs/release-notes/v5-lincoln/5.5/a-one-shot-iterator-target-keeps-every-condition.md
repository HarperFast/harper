---
section: Bug Fixes
---

A one-shot iterator, such as an array iterator or a generator, given to a static resource method as a collection target keeps every condition. Harper read the iterator for key parts before the table did, so the table ran on the conditions left over: `Table.delete(conditions.values())` deleted by the last conditions alone, and with one condition it deleted every record. An iterator or generator given as `conditions` is also read once, so an `allowDelete` or `allowRead` hook that reads it no longer narrows the delete. An iterator that yields nothing is passed on as given. Arrays, `Set`s and request targets are unchanged.
