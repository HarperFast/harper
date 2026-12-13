---
section: Bug Fixes
---

A finite one-shot iterator, such as an array iterator or a generator, passed to a table's static `delete`, `search` or `get` as a collection target (with `isCollection` set) or as its `conditions` keeps every condition. Harper read the iterator for key parts before the table did, so the table ran on the conditions left over: a generator lost all of them and `delete` removed every record, and a single condition did the same. An `allowDelete` or `allowRead` hook that reads the conditions no longer spends them before the table runs. An iterator that yields nothing is passed on unchanged. Arrays and `Set`s behave as before. A one-shot `conditions` iterator on a property that cannot be written, such as a getter or a read-only property, is now refused with a 400; pass an array instead. Not covered: a `loadAsInstance = false` table that checks permissions still deletes by no conditions, and an iterable that returns one shared cursor from `[Symbol.iterator]()`.
