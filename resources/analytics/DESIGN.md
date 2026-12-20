# resources/analytics/ — Design notes

Analytics recording and aggregation.

**Read this when:** touching `write.ts` aggregation or the raw-analytics cursor.

Index of every design note: [DESIGN.md](../../DESIGN.md).

---

## Analytics aggregation resumes from a raw cursor, which is not a clock (`resources/analytics/write.ts`)

`aggregation()` rolls up the raw reports in `hdb_raw_analytics` one `toPeriod` window at a time —
it stops at `firstForPeriod + toPeriod` so one cycle's main-thread msgpackr decode stays bounded
(#1538) — and resumes, exclusive, from `rawCursor`. Two rules hold that cursor:

- **It only ever moves to a record a cycle actually read.** It used to be one variable with the
  cadence marker, stamped with the cycle's end-of-run `Date.now()`, which discarded the remainder of
  a backlog longer than one window and every report written while the cycle ran, because nothing
  reads below the cursor again.
- **A cycle that reads nothing leaves it where it is.** An empty scan is not proof that nothing is
  there: worker report delivery does not await its table `put`, so a report can be uncommitted and
  invisible to the scan while carrying a key older than anything the cycle could compare against. No
  wall-clock reading is safe to put in the cursor for the same reason.

`lastAggregationTime` stays a pure cadence marker, stamped `now` at the end of every completed
cycle, so an idle node still aggregates once per period (#1538). A cycle that stopped at its window
edge sets `aggregationBehind`, which lets the next tick skip that guard: a backlog then drains one
window per half-period tick instead of waiting out the cadence it is already behind on.

Cycles must not overlap. `setInterval` does not await its async callback, so `runAggregationCycle`
holds a single-flight flag — two cycles reading the same cursor roll the same window up twice and
double every count in it.

`storeMetric` handles synchronous and asynchronous write failures: overload (503) is debug-logged,
other errors are warned, and the sample is dropped without retry. The wedged-commit regression in
`noAbortAfterTxnLog.test.js` keeps rejected metrics from escaping the collector or leaking rejections.

Still open for `hdb_analytics`: restart markers come from the newest stored analytics record, which can
skip backlog; aggregate writes are not joined before advancing the cursor, so failed rows are lost.
Synchronous refusals now drop a row instead of aborting a partially written cycle. The history store's
rollups do not share this (their cursor is the data, below); its tier 1 is written by the same cycle, so
it follows the same `rawCursor`, which `analytics.history` leaves alone.

**Retention cleanup keeps a cursor of its own.** `cleanupExpiredAnalytics` (`cleanup.ts`, used by
`hdb_raw_analytics`, `hdb_analytics` and the model-call writer) deletes keys below `now - retention`
starting from the end of the previous pass on the same store, not from the first key. Keys start with
a timestamp, so the expired rows are a prefix, and a RocksDB delete leaves the row and its tombstone
on disk until compaction: a scan from the first key steps over everything earlier passes deleted, a
cost that grows without bound (#4570). The cursor moves past a batch only after all of that batch's
removals settled successfully; a failed removal leaves it at the start of its batch for the next pass
to retry. A row written below the cursor is left until the next process starts.

Passes are single-flight per store and yield between batches. Where the store has `compact()`, a
process's first pass compacts the expired range before it scans (the scan from the first key would
otherwise walk an earlier process's tombstones; if that compaction fails, the scan runs anyway, since
deletion must not wait on compaction), and later passes compact at most hourly while any deletes are
uncompacted, including after a failed removal; a failed compaction is retried on that cadence. Manual
compaction is exclusive in rocksdb-js, so automatic compaction of the whole database waits while it
runs, and the three tables' compactions, uncoordinated, can queue back to back. Raw and aggregate
cleanup run only on the main thread; the model-call writer's timer runs on every worker that loads it,
so only the worker that owns store maintenance (`ownsStoreMaintenance`) cleans that table.

### Sampled series travel as bucket counts, which only ever add (`historyHistogram.ts`, `write.ts`)

A worker bins a series' values into the scale-4 buckets (`binValues`) and reports the counts; the main thread adds
them (`HistogramSum`), reads the period row's percentiles from the sum and hands that same `Histogram` to the history
cycle, whose rollups add again. So binning the union of any sets of values equals the sum of their bucket counts, from
a report to the coarsest tier, and a percentile is within `RELATIVE_ERROR` (2.17%) of the sample at its rank. Before,
a report carried ten points and every later stage interpolated, which read high and could not be merged
(harper#5438). What keeps it true:

- **One definition of a bucket bound.** `lowerBound` is `FRACTIONS[index & 15] * 2 ** (index >> 4)`; `bucketIndex`
  and the bit-level `binValues` (exponent, a guess from the top mantissa bits, one integer compare against
  `THRESHOLDS`, which are those same fractions) must agree on every float32, or two stages would file one value in two
  buckets. Whole-octave bounds are exact powers of two, so `coarsenBuckets` is a shift. `bucketReports.test.js` checks
  each bound's float32 neighbors against an integer-only oracle.
- **The report is a message, not a storage format.** A 5.4 aggregator reading a 5.5 report after a confirmed minor
  downgrade ([dataLayer/DESIGN.md](../../dataLayer/DESIGN.md)) would copy `histogram` onto `hdb_analytics` rows and, in
  a window that also holds its own entries of that series, throw on every cycle without advancing its cursor. A release
  must therefore not both report this shape and store reports in `hdb_raw_analytics`; `PeriodAggregate.add` takes a
  report as the object a thread sent, not as a row. The other way, a pre-5.5 row left by an upgrade folds its `count`
  and `mean`, and that series gets no percentiles for the period (`#unbinned`), since buckets for part of a count
  would rank as all of it.
- **A report's histogram is taken whole or not at all.** `HistogramSum.add` validates every run before adding a
  count (`countRuns`), so a damaged report cannot leave half its counts in a sum; its `count` and `mean` still fold.
- **Exact extremes hold on the period row only.** `quantiles` clamps to the merged `min`/`max` there; the history
  record keeps counts, so a rolled-up row reads the bucket's value (a constant 5 reads 5.07).
- **What is not binned.** Magnitudes beyond 2^-64..2^64 share the edge buckets, and a non-finite value (a number
  past float32 range is stored as `Infinity`) is in `count` and `total` but in no bucket; ranks cover the binned values.

### Analytics history reads the store alone from its first entry on (`resources/analytics/history*.ts`)

With `analytics.history`, every cycle is also one tier-1 entry of the store (`HistoryStore.writeCycle`), keyed by the
first `hdb_analytics` id the cycle minted. Reads splice the two sources at one point, so the table can stop being
written without touching them:

- **One cutover.** `firstKey`, the first tier-1 entry's key, written to the store's meta after that entry commits and
  repaired from tier 1 at open (`#recordFirstKey`), so it always names a committed entry. A read takes table rows below
  it and store entries from it on (`plan` in `historyRead.ts`); the first cycle's rows are all at or past it. A cycle the store missed (a failed write, the setting off for a while) is a gap, logged when the write
  fails and never patched from the table.
- **Timestamps place entries.** An entry is in a window, and in a bucket, by its key, as a table row is by its id; a
  coarse bucket is used only whole inside the window, and `storeEntries` asks the next finer tier for the window's
  edges and the buckets a tier lacks (a bucket past `end_time` stands in when no finer tier holds any of it). A coarse bucket that began before the cutover holds only cycles from it on, so
  `plan` splits the table interval at that entry; rows stay in time order and each bucket is emitted once.
- **Overflow is a series.** Series past the per-entry or lifetime caps merge into `path: '(other)'` (`mergeSeries`:
  per-row measures sum, the rest fold as usual), which the store serves like any series. Conditions on measures are
  checked on the store's rows, so no read needs the table for time the store covers.
- **The rollup cursor is the data.** `rollup` folds tier n into tier n+1 from the bucket after the newest tier-(n+1)
  entry, and only once tier n holds an entry at or past the bucket's end, so a restart neither skips nor repeats a
  bucket. Keys strictly increase within a tier (`#append` clamps them), so readers stop at the first key past the
  window: `log.query({ end })` filters rather than stops.
- **Tiers expire by age alone.** Each tier's log deletes its files by its own recorded retention
  (`transactionLogOptions`, applied at open and by the hourly `purgeLogs()`), whatever the rollup did, so a tier's disk
  is bounded by its retention even with a stalled rollup: `writeHistoryCycle` calls `maintain` outside the rollup's
  `try`. Known limits, accepted: after downtime longer than a tier's retention, the tail of one coarser bucket that was
  not rolled up yet is lost (at most one tier-2 bucket of tier-1 cycles, 10 minutes by default); and a rollup that keeps
  failing for longer than a tier's retention loses the cycles it did not roll up. The validator keeps each retention at
  least twice the next tier's period, so a running node whose rollup works rolls a bucket up before its cycles expire.
- **Definitions before references.** New series ids, catalog rows and structon structures are `putSync` and
  `syncWal()`ed before the entry that uses them is appended (`#append`); a failed write reloads the in-memory
  dictionary and encoder from the store. The entry's transaction writes nothing else, so `maintain` flushes after
  each cycle (a log-only log's flushed position moves only on a flush) and purges hourly.

Per-measure presentation follows `bucketResults`, so a rolled-up or bucketed row means what a bucketed table row
means (`foldState`): the store cannot tell a per-period delta from a gauge, so no sum over periods is ever presented. Stored
percentiles ride with every block (`addPercentileColumns`) so a read that does not fold never decodes a histogram.
The store is opened and read only on the main thread (`getHistoryStore`); `chooseOperation` forwards the three read
operations from a worker, and the bridge streams `get_analytics` rows back over a transferred port
(`STREAMED_RESULT_OPERATIONS`; the rows are pulled after the request context exits). With history configured, a store
that cannot be consulted is a 503, never the table (`historyStoreForRead`). It stands aside while `hdb_analytics` replicates
(`historyConfigured`), and its directory is nested under `` `analytics` `` so no database scan opens it. Pinned by
`historyRead.test.js`, `historyStore.test.js` and `historyRecord.test.js`.

## A reset ends the window that was being flushed too (`resources/analytics/write.ts`)

After `setAnalyticsEnabled()` returns, no listener or sink on that thread receives a sample recorded on
it before the call; other threads keep their own windows. Dropping `activeActions` and the timer covers
the window still being recorded, and the queue-depth high-water marks restart with it. `actionIndex`
holds only actions an `activeActions` lookup returned, and only for primitive arguments (an object
would key by identity and split per call), so alias spellings and key collisions that `actionKey`
merges stay one action; it is replaced with `activeActions` here and at each rotation, since
a stale index would take later samples into an action nothing reports.
`flushAnalytics()` has already rotated the previous window out and yields once per action, so it also
captures `analyticsGeneration`, which every reset advances, and stops after a yield, before each
listener and before the sink once it changes. A listener that resets keeps the report it was handed, as
do the listeners before it; later listeners and the sink do not get it. Pinned by the three in-flight
cases in `../../unitTests/resources/analytics/aggregationCycle.test.js`.

## Per-thread rows carry a `thread` attribute under their own metric name (`resources/analytics/write.ts`)

A raw entry marked `perThread: true` is rolled up per `(metric, path, method, type, threadId)` and stored as one row per thread with `thread` set, the way `path`, `method` and `type` are dimensions. `event-loop-delay` is recorded that way by every thread that has `perf_hooks.monitorEventLoopDelay` (Bun does not): a histogram at 20 ms (`server/eventLoopDelay.ts`). The flush reads and resets it before its first yield. A window that opens after an idle gap, more than `analyticsDelay` since the last flush, or at boot, resets it again, so a report's delay covers its own window and a stall during the gap is not reported (`server/DESIGN.md`); a window that opens sooner keeps the histogram, so under sustained load only the flush resets it. A reset discards the interval up to the next firing, so a stall that begins in the same loop turn as a reset is not measured, and if it runs past the deadline the report has no `event-loop-delay` entry. The flush reads one timer turn after its deadline, so a stall that began after the sampler's last firing and ran past the deadline is in that report. The sampled metrics in `PER_THREAD_METRICS` are additionally rolled up once per thread, across all their keys, under a second name (`duration` as `duration-by-thread`, with its `count` and count-weighted `mean`), never as extra rows of their own metric: a consumer that sums every `duration` row would double count. One row per thread per period keeps the cost bounded by the thread count rather than by the number of paths, methods and operation names, so there is no switch; the per-path detail for each thread stays in the raw reports for the raw retention. Rows stay flat scalars because the Grafana datasource's Go backend has no case for an object-valued attribute and panics on one.

`byThread` gauges still fold into one row (sum across threads, peaks per thread). The fold sums the measures the thread records carry and leaves `period` alone, so the row keeps the aggregation window instead of a zeroed `period`, and thread records are built without `threadId`, so the row carries no summed thread id.

## Aggregation folds each measure over only the samples that carry it (`resources/analytics/write.ts`)

A key's raw samples need not carry the same measures: callback metrics (`recordAction(fn)`) and
analytics listeners report whatever fields they have, and a raw backlog can come from another
version. `aggregation()` keeps, per fold target (an action, or one thread's record for `byThread`
metrics), the count of samples that carried each measure in the cycle-local `measureCounts` map —
not on the action, which `storeMetric` persists and aggregate listeners receive. A measure's first
sample seeds it, `max[A-Z]`-named measures fold with `Math.max`, and the rest are a running mean
weighted by that count. A measure in every sample has a count equal to the target's `count`, so it
folds exactly as before; keep the running mean, since sum-then-divide rounds differently.

The `byThread` combination sums every thread record's numeric fields into the entry, so a measure
the key's first sample lacked, or that only some threads carry, is kept. That holds only while a
thread record carries nothing but measures and its `count`, which the thread count then replaces:
the fold keeps `total`/`ratio` on non-thread actions only, so a `ratio` on a thread record is
always a caller's measure.

### A bucketed read returns the mean stored row (`resources/analytics/read.ts`)

`get_analytics` with `bucket_ms` folds rows into one per (epoch bucket, node, series) in `bucketResults`. A stored row's measures can be gauges or per-period deltas (the RocksDB counters, `resource-usage`) with nothing to tell them apart, so every numeric measure, `count` and `period` included, is averaged: when every folded row carries both, the mean of deltas over the mean of periods is their rate, exactly. Only per-observation statistics (`mean`, `median`, `pN`) weigh by `count`; `ratio` is recomputed as Σtotal/Σcount over every row carrying both, because a single-sample period is stored without one, and a peer's row folds into itself; `max[A-Z]` measures take the max (`MAX_MEASURE_NAME`, shared with the writer); a `cumulative` series is replaced by its newest row; `bucketRows` restores the total of a per-period counter that every folded row carries, and weighs only a peer's response, since a stored row's `bucketRows` is a caller's measure.

A bucket is emitted when the stream passes it only when a two-sided window pins the scan to primary-key order, so `get()` closes an open end (the operation requires `start_time`); any other shape, an `or` of id ranges included, can revisit a bucket, so all are held to the end. With an explicit `get_attributes` the search also reads the series attributes, `count`, `total` and `cumulative` (`withBucketInputs`), because a projection pushed into the search would merge series and drop weights; the folded row is projected back. The coordinator of a `replicated` query folds every peer's rows again, weighting by `bucketRows`, so a peer that ignores `bucket_ms` cannot return raw rows into a bucketed response. Pinned by `bucketedRead.test.js` and the `bucketResults` cases in `read.test.js`.

## Full-text collection follows actual handle ownership

`fullTextTelemetry.ts` keeps private per-handle baselines and carries exact counters into a stable worker/index/role series. `nativeFullTextTelemetry.test.js` pins reader churn, wrap/precision, optional recording unions and peer-gauge aggregation; cached aggregate names include null leaves, so a live peer's queue age survives a newest null observation. `nativeFullTextTelemetryClose.test.js` holds backend close across live-peer timer ticks and recording changes: closing handles are neither sampled nor reconfigured until settlement. Completed registrations release references; inactive groups remain until their final row drains. Pending export has a 128-row bound with explicit drop counts. Graceful HTTP/job exit reuses the serialized analytics flush after owner cleanup, drains pending rows and samples open handles without overflowing that bound (`nativeFullTextTelemetryShutdown.test.js`).

`fullTextTelemetryRuntime.ts` joins removable internal consumer demand with live operator policy. The consumer hook is an internal diagnostic/test seam with no production caller yet. Only operator demand enables persistence; persisted optional fields reflect the union of recording requests. No demand means no timer; no cold handles open. Exact counters are decimal strings; `cumulative` retains the newest worker row instead of averaging. Lost final counts force a new series on the next live observation. Overflow prefers replaceable live rows, ordered by last refresh, before final rows; dropped live totals remain recoverable. Main also filters worker rows by its receive-time policy; transition losses, including final rows, do not increment `droppedRows`. Failed closes reconcile deferred recording even with no demand; a never-enabled handle may receive an idempotent configure-off call. `aggregationCycle.test.js` verifies counters above 2^53 survive storage and `get_analytics`.

`watchFullTextTelemetryConfiguration` initializes and reloads through the shared watcher's nested root, environment overlay and transactional `refreshConfigSubtree`; it never reads the missing camel-case flat aggregate. Invalid edits retain valid policy. Missing files retain valid policy and overrides, matching the root watcher; valid edits retire only changed overrides. `fullTextTelemetryConfiguration.test.js` pins initialization, override retirement and deletion/recreation. Native runtime/query policy remains frozen separately. Binding telemetry types are structural: `buildDist.test.mjs` checks compilation and emitted declarations without the optional package.

Final main-thread analytics flush joins pending table writes, including received worker reports still loading their records, before sampling the raw-store commit barrier. This is commit completion, not a new disk-sync guarantee; the process shutdown deadline still bounds it. `describe_metric` omits null-valued attributes from inferred metadata rather than describing unavailable scalar observations as objects; stored rows and `get_analytics` retain their null values.
