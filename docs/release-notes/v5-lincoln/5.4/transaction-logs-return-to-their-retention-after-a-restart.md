---
section: Storage
---

### Transaction Logs Return to Their Retention After a Restart

On RocksDB, a transaction log that had grown past [`logging.auditRetention`](/reference/v5/logging/configuration#loggingauditretention) could stay many times that size for days after a restart or upgrade. Before Harper deletes a log file it reads any file an earlier process wrote, and it limits how long one cleanup pass spends on those reads, so a pass removed only part of the backlog. The next pass then ran at the regular interval, a tenth of the retention period: about seven hours for the default `3d`.

From v5.4.7, a pass that leaves expired log files behind is followed by another about 10 seconds later (longer after a pass that itself took seconds), for as long as passes keep removing files from a log that still holds expired files. When a pass removes nothing from any such log, Harper waits twice as long before each further attempt, up to the regular interval. A log within its retention is cleaned up at the regular interval, as before.
