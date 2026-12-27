---
section: SQL
---

### SQL Loads mathjs Only for the Aggregates That Use It

The first SQL statement a Harper process ran loaded the mathjs package, which then held about 22 MB of heap for the life of the process, whatever the statement was. mathjs serves only the legacy engine's `MAD`, `MEAN`, `MODE`, `PROD` and `MEDIAN` aggregates, so it is now loaded the first time one of them is computed. A process that runs no such aggregate on the legacy engine no longer loads it. Results are unchanged.
