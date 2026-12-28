---
section: 'Upgrade Notes'
---

### Full-Text Indexes Carry Over From 5.4

Harper now ships `@harperfast/fulltext` 0.9.1, still on Tantivy 0.27. Full-text indexes written by Harper 5.4 (fulltext 0.9.0) resume from their saved checkpoint without a rebuild. An index still rebuilds when its files are missing or corrupt, or when the transaction log it must replay is no longer retained, so plan disk space and time for that case. Stop all processes that share an index before starting the new version, and follow the [upgrade checklist](/reference/v5/full-text-search/overview#upgrade-checklist).
