# Index build handoff

How a RocksDB index build that starts from nothing takes its store over from the threads that still write it.

**Read this when:** touching `indexHandoff.ts`, `runIndexing` or `handOffIndexStores` in `databases.ts`, or the index fence in `updateIndices` (`Table.ts`).

Index of every design note: [DESIGN.md](../DESIGN.md).

---

A thread that opened an index under other options, or for the previous contents, must not write to its store once a build has cleared it. Outgoing HTTP workers serve writes throughout a rolling restart, and theirs corrupted the rebuilt HNSW graph ([#5724](https://github.com/HarperFast/harper/issues/5724)). Comparing options on reload is not enough: a transaction staged before the reload commits after the clear. So `handOffIndexStores` goes through every thread twice:

1. Every thread reloads, replaces a handle whose definition changed, marks it `awaitingClear`, and answers once no commit staged before that is outstanding (`adoptIndexBuilds`). From then on `updateIndices` skips the index and only validates the value.
2. The builder takes the index's runner lock, clears once and publishes the build's id in shared memory (`publishClearedBuild`). A thread that reloads later reads that id to tell whether the store is ready.
3. Every thread reloads again and admits writes. Only then does the scan start, so it adds every entry whose write was skipped.
4. The build drops what the store already holds before it scans (`dropEarlierEntries`). Threads are admitted one after another, so one that was still fenced can have changed or deleted a row whose entry an admitted thread had written, and the scan cannot find an entry that is no longer true.

What must hold:

- **No answer is never an answer.** A thread that exits counts once main has seen it end, because a sibling's port closes while the exiting thread's native commits may still run (`broadcastToEveryThread`). A thread that is still silent at the handoff's deadline fails the build; the store is never cleared without its answer.
- **A conflict retry is never re-staged**, because its native transaction can hold a durable log entry. So `settleCommitsStagedBefore` waits for the whole retry chain, and every backoff is tracked, logged or not. A first submission staged before the change is re-staged through the current handles.
- **Each clear has a build id of its own**, a restart of the scan included, since threads admit writes by that id. A build that resumes from a checkpoint clears nothing, so its new id must not make a retried write skip the index (`adoptIndexDescriptor`).
- **Completion reaches every thread too**, and a thread whose reload fails then repeats it by itself (`reloadUntilLoaded`). It is what lifts the fence on a native index, which has no second round.
- **Only its runner resets a native index.** The builder removes the durable cursor, and flushes that, before the row stops saying that a build is running, so a crash leaves either the claim or a missing cursor, and both rebuild.
- **The build inserts each custom-index row in its own optimistic transaction**, and reads the row again when it is refused. A blind write would replace the entry point or a neighbour list that a writer had just committed, and cut rows off from search.

Not covered: an index added to a table without records claims no build, since every first write of a new attribute would then answer 503, so a first insert that was already staged misses the index. Step 4 removes a plain entry by its decoded key, so it misses one whose id has a binary part that decodes to a string. A query that selects only the id and the indexed attribute can return such an entry, because it never loads the row.

LMDB has none of this ([#4256](https://github.com/HarperFast/harper/issues/4256)): its build clears without waiting, and feeds a custom index outside a transaction.
