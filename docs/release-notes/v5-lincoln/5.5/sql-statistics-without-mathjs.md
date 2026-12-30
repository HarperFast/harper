---
section: SQL
---

### SQL Statistics Aggregates No Longer Use mathjs

The legacy engine's `MAD`, `MEAN`, `MODE`, `PROD` and `MEDIAN` aggregates are now computed by Harper itself, and Harper no longer installs the mathjs package. The first SQL statement a process ran used to load mathjs, which then held about 22 MB of heap for the life of the process.

Results are the same, with two corrections:

- `MEDIAN` and `MAD` compare values exactly, with -0 before +0. mathjs chose the middle value around a random pivot and treated two values as equal when they were within 1e-12 of each other in proportion, or within 2.2e-16. `MAD` over the same rows could therefore differ in its last digits from one statement to the next, and `MEDIAN` of values closer together than 2.2e-16 could be a value that was not the middle one.
- `MODE` counts a string that is also the name of a built-in object member, such as `toString`. mathjs left such a value out.

An application that imported mathjs from Harper's own installation must now declare mathjs as its own dependency.
