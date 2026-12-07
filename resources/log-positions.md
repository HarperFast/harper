# Log positions

A key position is this node's watermark, and another origin can commit below it late (harper#2928). **A position per transaction log resumes a collection in arrival order** (`LOG_CURSORS`, RocksDB; harper#3790).

- A `LogPosition` names the transaction it follows (start place and timestamp) in one log of one node and generation (`positionUsable`).
- rocksdb-js reads an offset unchecked and a machine crash can lose a log's end, so a saved position is read from only through `positionAfter`, which requires that transaction to still be there; else that log is read by key (`positionFallback`).
- Only a log read with no key filter is tracked (`trackPositions`): a filter hides where a transaction starts.
- A log cannot be read backwards, so `positionBefore` reads forwards to find the transaction before a place.
- No key bounds an arrival-order read, so the replay's highest key is the scalar candidate only once every log is read to the handoff (`subscribeLogCursors.test.js`).
