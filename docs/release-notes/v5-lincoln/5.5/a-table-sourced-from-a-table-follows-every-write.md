---
section: Bug Fixes
---

A table [sourced from another table](/reference/v5/resources/resource-api#a-table-as-the-source) now follows every write to that table. Before, each worker thread applied only the writes it made itself, so a write made through the Operations API, SQL, a bulk load job or a replication worker thread never reached the sourced table: it kept serving the old row, kept rows the source had deleted, and its subscribers received no event. One worker thread now reads the source table's transaction log and applies every thread's writes. On a cluster every node does so for its own copy, so declare a sourced table `@table(replicate: false)` unless it should also receive its peers' copies of each change. Rows that went stale before the upgrade are not repaired by it: write them again in the source table, or [invalidate](/reference/v5/resources/resource-api#invalidatetarget-requesttarget--id-context) them in the sourced table so the next read fetches them.
