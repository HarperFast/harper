# Log positions

A key position is this node's watermark, and another origin can commit below it late (harper#2928). **A position per transaction log resumes a collection in arrival order** (`LOG_CURSORS`, RocksDB; harper#3790, harper#4516).

- A `LogPosition` names a transaction (where the one before it in its file ended, else its file's start, and its timestamp) in one log of one node and generation (`positionUsable`). Every reader names it alike (`nameInFile`, `transactionBefore`).
- rocksdb-js reads an offset unchecked and a machine crash can lose a log's end, so a saved position is read from only through `positionAfter`, which requires that transaction to still be there; else a resume reads that log by key (`positionFallback`) and `readLogEvents` refuses (`planLogRead`).
- Only a log read with no key filter is tracked (`trackPositions`): a filter hides where a transaction starts.
- A log cannot be read backwards, so `positionBefore` reads forwards to find the transaction before a place.
- No key bounds an arrival-order read, so the replay's highest key is the scalar candidate only once every log is read to the handoff (`subscribeLogCursors.test.js`).
- Heads are `lastCommittedPosition`, advanced only once a commit is visible (`logHeadVisibility.test.js`).
- An event passes its transaction only at the transaction's last entry (`logPositionOf`); one committed before the subscription registered never passes (`committedAtRegistration`), since the heads read after subscribing cover it.
- **Positions trust the log's storage.** A log entry carries no checksum (rocksdb-js), and positions add none: an entry damaged so that it still decodes is read as what it decodes to. Detecting that needs a per-entry checksum, a log-format change; only a read that throws ends a feed (`ResumeHistoryUnavailableError`).
