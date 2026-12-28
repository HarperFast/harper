---
section: 'Upgrade Notes'
---

### Full-Text Indexes Carry Over From 5.4

Harper now ships `@harperfast/fulltext` 0.9.1, still on Tantivy 0.27. A full-text index written by Harper 5.4 (fulltext 0.9.0) resumes without a rebuild when it has a saved checkpoint Harper can use. It rebuilds when it has no checkpoint yet, when its files are missing or corrupt, or when the transaction log it must replay is no longer retained, so plan disk space and time for that case.

Stop all processes that share an index before starting the new version, and follow the [upgrade checklist](/reference/v5/full-text-search/overview#upgrade-checklist). Returning to 5.4 after 5.5 has written to an index is not a qualified rollback procedure.
