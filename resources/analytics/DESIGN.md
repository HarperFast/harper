# resources/analytics/ — Design notes

Analytics recording and aggregation.

**Read this when:** touching `write.ts` aggregation or the periods that wait for it.

Index of every design note: [DESIGN.md](../../DESIGN.md).

---

## Analytics aggregation is not from a raw cursor (`resources/analytics/write.ts`)

The main thread stores no report. `addAnalyticsReport` folds each one into the open window's `PeriodAggregate`
(`WaitingWindows.add`); `aggregation()` takes every window that is over (`takeDue`) and works each clock period that
ended (`workPeriod`). Releases before 5.5 stored every report in `hdb_raw_analytics` and read it back from a cursor;
the rules that make the in-memory path produce the same rows, and keep it bounded:

- **Windows and periods are on the clock.** A period is `[kP, (k+1)P)` of the arrival clock and a window
  `[kW, (k+1)W)`, with W dividing P (`historyWindowMs`; W = P with history off), fixed at the period's first window
  (`windowLength`). A window also closes W of `performance.now()` after it opened, for a clock that holds still, and
  at the next cycle if it opened under another period length; a period, for its listeners and measurements, a
  period's length after a cycle met it (`GatheredPeriod.opened`), but its bucket is rolled up only once the arrival
  clock passes its end (`through`), since a held clock still keys windows into it. Period work runs once per period: `workedThrough` only
  moves forward, and a stall works the newest boundary it passed with no window once, not every one missed. So
  `hdb_analytics` writes and `onAnalyticsAggregate` keep one per period without a cadence marker, an idle node still
  works each period (#1538), and `aggregationCycle.test.js` (`clockPeriodRows`) compares each period's rows with a
  direct fold of its reports.
- **A window is taken once.** A cycle that fails before every row is issued counts its reports as dropped. Keeping
  them would store rows twice, since `storeMetric` does not await its writes and some may have landed.
- **The fold is synchronous, in the message handler.** A report costs the main thread its rows once, on arrival
  (`PeriodAggregate.add`), instead of a write then and a read and a fold at the cycle. A report that throws partway
  leaves the rows it had folded, which the period's `last` and `reports` already cover.
- **What waits is bounded, and what is dropped is counted.** A window holds a row per series, not per report. At
  most `MAX_WAITING_PERIODS` periods' worth of sealed windows and `MAX_WAITING_ROWS` rows across them wait; past
  either, the oldest sealed window is dropped with one warning and its reports are added to `droppedReports`. The
  open window and the newest sealed one are kept whatever their size.
- **Arrival listeners run after the fold.** `onAnalyticsReport` hands each report on in its own `try`, so a listener
  neither changes what is aggregated nor waits for the period. A listener must not change the rows it is handed; the
  scrape fold reads them only during its call.
- **A clean stop stores what waits for the store; a kill loses it.** `flushAnalyticsForExit` on main
  (`drainAnalyticsForExit`) stops the scheduler, awaits the cycle in flight, then appends every waiting window, and a
  deferred last entry, whose period's sink is the store, and flushes and closes it (`drainHistoryForExit`). No cycle,
  listener, rollup or purge runs once exit began; the next process rolls the cut period up with its own windows of
  it, since `rollup` folds a bucket only once period work passes its end. A table-sink period cut by a stop is lost.
  A kill loses the open window and those no cycle appended yet, about W and a report interval while cycles keep up: an append is a log
  write that survives the process. The exit flush's reports reach the arrival listeners; a first report at exit
  starts no scheduler. With `aggregatePeriod: 0` no cycle runs, so nothing is folded.
- **The table stays declared.** `hdb_raw_analytics` remains in `json/systemSchema.json` and
  `NON_REPLICATING_SYSTEM_TABLES`: the flag is applied at catalog load to tables that exist, and a 5.4 node (a peer,
  or this node after a downgrade) writes the table, so an undeclared one could come up replicating.
  `clearStoredReports` empties it once per process, on the first report received before exit begins, when it holds a row; a failure is logged
  and left to the next start.

The scheduler is a `setTimeout` chain, rearmed in `finally`, that fires just after each window's end
(`scheduleAggregation`). Cycles must not overlap: tests drive cycles too, so `runAggregationCycle` holds a
single-flight flag, since a cycle that started inside another would take windows out of order.

`storeMetric` handles synchronous and asynchronous write failures: overload (503) is debug-logged,
other errors are warned, and the sample is dropped without retry. The wedged-commit regression in
`noAbortAfterTxnLog.test.js` keeps rejected metrics from escaping the collector or leaking rejections.

Still open for `hdb_analytics`: aggregate writes are not joined before the cycle ends, so failed rows are lost.
The history store's rollups do not share this (their cursor is the data, below); with history on, its appends are a
cycle's only writes, and they are awaited.

**Retention cleanup keeps a cursor of its own.** `cleanupExpiredAnalytics` (`cleanup.ts`, used by
`hdb_analytics` and the model-call writer) deletes keys below `now - retention`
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
runs, and the two tables' compactions, uncoordinated, can queue back to back. Aggregate
cleanup runs only on the main thread; the model-call writer's timer runs on every worker that loads it,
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
- **The report is a message, not a storage format.** A 5.4 aggregator reading a stored 5.5 report after a confirmed
  minor downgrade ([dataLayer/DESIGN.md](../../dataLayer/DESIGN.md)) would copy `histogram` onto `hdb_analytics` rows
  and, in a window that also holds its own entries of that series, throw on every cycle without advancing its cursor.
  So a release that reports this shape stores no report (above), and `PeriodAggregate.add` takes a report as the
  object a thread sent, not as a row.
- **A report's histogram is taken whole or not at all.** `HistogramSum.add` validates every run before adding a
  count (`countRuns`), so a damaged report cannot leave half its counts in a sum.
- **Exact extremes hold on a row from one window only.** `quantiles` clamps to the merged `min`/`max` there; the
  history record keeps counts, so a row of several windows or periods reads the bucket's value (a constant 5 reads 5.07).
- **What is not binned.** Magnitudes beyond 2^-64..2^64 share the edge buckets. A number that is not finite as a float32
  never enters a window (`accepts`): its row would have a count and no histogram, which is what a count row looks like.
  Numbers and counts recorded under one key are separate actions (`recordOtherKind`), or one would lose the other's.

### Analytics history reads the store alone from its first entry on (`resources/analytics/history*.ts`)

With history on (`historyConfigured`; the default comes from the `analyticsHistory` gate, no restart, since each cycle
picks its sink as it meets a period), each window is one entry of the finest tier (`appendHistoryWindow`), tier 1 is
rolled up from them, and nothing goes in `hdb_analytics`: the main thread's own rows join the period's last window
through `historyCycle`. Reads splice the two sources at one point:

- **One sink per period, chosen when a cycle first meets it** (`GatheredPeriod.store`, from `historyTakesCycle()`).
  A window the store then refuses (a failed open or write) is a gap and is never put in the table: a row there is
  unreadable from the cutover on, and before the first entry it would sit below a later cutover as a second, partial
  source. An entry's key is its window's start (`storeKey`), or just past the newest `hdb_analytics` row this node
  minted (`lastTableRowTime`, seeded at start by `newestLocalRowTime`), even past its own period: a period worked
  late mints table rows past the next period's end, and the cutover must stay above every one. `http.logging.id`'s
  counter is a shared buffer on the table's store and needs the table open, not rows. With the setting off again
  reads are the table's, so the time the store covers reads empty until it is back on.

- **A store that never held a cutover and cannot be opened is the table's for the process** (`tableOnly`, one
  warning); one that may hold it is a 503. `hasCutoverEvidence` decides, before the first open: any tier's log
  directory holds a `*.txnlog` or `txn.state`. The first entry creates the segment, and retention can delete every
  segment but leaves `txn.state`; opening a store writes neither. Only a missing directory, or a file in its place,
  is no evidence: any other error counts as evidence. The latch lasts for the process, since a later open would put
  a cutover above periods the table took.
- **One cutover.** `firstKey`, the first entry's key in tier 0 (the finest), read from tier 0 until it is sealed (`#sealCutover`,
  before the first rollup, in `maintain` and at exit): a flush makes the entry durable, then the marker is written and `syncWal()`ed, so a power
  loss cannot keep the marker and lose the entry. Whether it is sealed is read from the store at open only: a marker
  this process wrote is readable before it is synced. No rollup runs before that, or a coarser tier could hold
  cycles below a cutover read back from tier 0. A read takes table rows below it and store entries from it on
  (`plan` in `historyRead.ts`); the first cycle's rows are all at or past it. A cycle the store missed (a failed
  write, the setting off for a while) is a gap, logged when the write fails and never patched from the table.
- **Timestamps place entries.** An entry is in a window, and in a bucket, by its key, as a table row is by its id; a
  coarse bucket is used only whole inside the window, and `storeEntries` asks the next finer tier for the window's
  edges and the buckets a tier lacks (a bucket past `end_time` stands in when no finer tier holds its part of the window).
- **Retention picks the tier a read starts from; holdings pick who answers** (`chooseTier`, `heldEntries`). A tier can hold
  less than its retention: it was raised, or a new period started an empty log. Time that neither the starting tier nor a
  finer one holds comes from the next coarser tier that does, up to an edge of that tier's own buckets, or a bucket
  would be counted twice or left out. Starting every read at the finest tier would change what a healthy store returns
  (a 7-day read is 10-minute rows). Only a condition on a measure, or a `bucket_ms` shorter than the period, starts
  there, so a timestamp's rows do not depend on `start_time`, except in the coarser bucket where the handover falls. A
  hole inside a log (the period changed and changed back) stays a gap. A
  coarse bucket that began before the cutover holds only cycles from it on, so `plan` splits the table interval at
  that entry; rows stay in time order and each bucket is emitted once.
- **The finest tier answers only a `bucket_ms` shorter than the period** (`usableTiers`). Any other read has a row per
  aggregation period for recent time, as `hdb_analytics` does, so a caller's row count and what `count` means do not
  change with history on.
- **Overflow is a series.** Series past the per-entry or lifetime caps merge into `path: '(other)'` (`mergeSeries`:
  per-row measures sum, a cumulative series' counters without dividing by the periods covered, the rest fold as
  usual), which the store serves like any series. Conditions on measures are checked on the store's rows, so no read
  needs the table for time the store covers.
- **The rollup cursor is the data.** `rollup` folds tier n into tier n+1 from the bucket after the newest tier-(n+1)
  entry, and only once tier n holds an entry at or past the bucket's end, so a restart neither skips nor repeats a
  bucket, and what a rollup leaves out is lost for good. So an entry or block that does not decode is folded from
  the next finer tier's entries for its span (`#foldEntries`), what has no finer copy is left out with one warning
  per bucket. Period work rolls the finest tier up with `through` at the period's end, after appending its last
  window, so the period's bucket is folded whole even before a later window exists.
- **A tier is named by its place and period** (`tiersFrom`: `tier-<n>-<ms>`, and `finest-<ms>` outside that
  numbering, so adding it shifts no number). Its entries are read and rolled up by the length it has now and kept by
  its own retention: a log of another length would be skipped or folded twice, and one another tier opened would be
  purged by that tier's retention. A new length or place starts an empty log instead. A node that aggregates nothing
  reads the newest `tier-1-*` and `finest-*` logs (`newestTierPeriod`).
- **Only the first rollup adds.** A window's rows carry flags (`REPORT_ROW`, `SUMMED`, `UNBINNED`, a trailing block
  section written only when set) and each measure's sample count (`weights`, from `#measureCounts`). Into tier 1,
  `addWindow` adds counts and totals, merges histograms, weighs each mean by its own samples (a report row without
  `count` is one sample), keeps a cumulative series' newest sample and a gauge's mean over windows (`foldState`, the
  store's gauge rule), and `periodRowState` turns the sum into the row a direct fold of the period's reports gives,
  so tier 1 holds what it held without the finest tier (`historyWindows.test.js`). Only a summed gauge such as
  `memory` differs: a window sums the threads that reported in it, so a worker silent for some windows weighs less. Rolled-up rows carry no flags, so the
  coarser rollups present means (`foldState`), as below. A read skips an entry whose block for its metric does not decode, so the finer tier answers that span.
  An entry is a plain msgpack map of metric name to block, so it decodes with no dictionary beyond the series and
  the catalog. Keys strictly increase within a tier (`#append` clamps them), so readers stop at the first
  key past the window: `log.query({ end })` filters rather than stops.
- **Tiers expire by age alone.** Each tier's log deletes its files by its own recorded retention
  (`transactionLogOptions`, applied at open and by the hourly `purgeLogs()`), whatever the rollup did, so a tier's disk
  is bounded by its retention even with a stalled rollup: `writeHistoryPeriod` calls `maintain` outside the rollup's
  `try`. Known limits, accepted: after downtime longer than a tier's retention, the tail of one coarser bucket that was
  not rolled up yet is lost (at most one period of finest windows, or one tier-2 bucket of tier-1 cycles, 10 minutes by default); and a rollup that keeps
  failing for longer than a tier's retention loses the cycles it did not roll up. The validator keeps each retention at
  least twice the next tier's period, so a running node whose rollup works rolls a bucket up before its cycles expire.
- **Definitions before references.** New series ids and catalog rows are `putSync` and `syncWal()`ed before the
  entry that uses them is appended (`#append`). A failed write leaves the in-memory dictionary as it was: an id it
  staged and did not apply is staged and put again by the next write that needs one, and the next write syncs
  whatever the failed one put; a failed commit only makes the newest key be read back. The entry's
  transaction writes nothing else, so `maintain` flushes after each period (a log-only log's flushed position moves
  only on a flush) and purges hourly.

Above tier 1, per-measure presentation follows `bucketResults`, so a rolled-up or bucketed row means what a bucketed
table row means (`foldState`): a period row does not say whether it is a delta or a gauge, so no sum over periods is
ever presented. Stored
percentiles ride with every block (`addPercentileColumns`) so a read that does not fold never decodes a histogram.
The store is opened and read only on the main thread (`getHistoryStore`); `chooseOperation` forwards the three read
operations from a worker, and the bridge streams `get_analytics` rows back over a transferred port
(`STREAMED_RESULT_OPERATIONS`; the rows are pulled after the request context exits). Reads follow the same rule
as cycles when the store cannot be consulted (`historyStoreForRead`). It stands aside while `hdb_analytics` replicates
(`historyReadable`, asking the `analyticsReplicates` that `databases.ts` asks); a node that writes none (`historyConfigured`: read-only, or no aggregation) still reads a store
that may hold a cutover, and creates none, and its directory is nested under `` `analytics` `` so no database scan opens it. Pinned by
`historyRead.test.js`, `historyStore.test.js` and `historyRecord.test.js`.

### Process metrics outlive worker windows

`scrapeMetrics` arms one main-thread accumulator on the first scrape: after `chooseOperation` authorizes
`get_analytics`, or on a `GET` to the metrics listener, which authorizes nothing.
On the operations path, only the internal dispatch argument and ITC envelope select that iterable; the HTTP body
cannot select it.
The accumulator is an `onAnalyticsReport` listener, so it is offered each new report once, including a period that straddles activation.
`Metrics.report` folds a whole report before the listener call returns, as the history fold does, so a scrape
never lags stored analytics; only validation and the admission limits below skip samples. It keeps no queue and no copy of the rows.
`storeCollectedMetric` adds the main thread's own measurements. A cycle's period rows reach `storeMetric`
directly, because their reports already reached the accumulator or predate the first scrape. A sampled row adds the
worker's scale-4 bucket counts, regrouped by `coarsenBuckets` into powers of four, which holds them exactly.

A lifetime counter cannot move between paths. `Metrics` uses the history dictionary's `seriesOverflows`
rule without the saved entry's popularity ranking. The live limits are 1,000 keys per metric and 4,096
points overall, charging each field separately. An extra overflow point per family can still grow
after both limits. Only accepted samples reserve families and names. Group missing points after
validation, suffix collisions and the per-metric overflow check. If a new identity cannot fit as a
group, that metric stops admitting new identities so narrower reports cannot leave overflow.
Registration is checked only for unseen labels, so worker turnover cannot reroute a pinned counter; counts an
operation reports before it registers stay in `(other)`, and its own series starts at registration.
A pinned identity keeps its points. Reject a whole group of additions if the family budget runs
out or the group cannot fit on a pinned identity.
The drop counter counts those refusals and losses at the family limit.
Only gauges lose a worker's contribution on exit. Recompute them from live snapshots to avoid
subtraction error. An overflow gauge peaks over the latest reports or the latest collection.
Worker snapshots replace ordinary gauges on each report. Sparse full-text readings survive
intervening windows and clear on disable or worker exit. A close retires a named reading.
In overflow it cannot prove that all peers closed, so retain the last reported live peak.
Only a completed storage sweep can hide an absent database, table or log gauge. An omitted
measurement can mean a failed read as well as removal. The next successful reading restores it.
A scrape can span reports, but `formatSample` reads a histogram's buckets, count and sum without yielding.
Pinned by `metrics.test.js` and `native-metrics.test.ts`.

### A metric's exported names are fixed at its first admission

A collector identifies a series by its name and labels, so they cannot change within a process. `Metrics` reads a
metric's declaration (`MetricDeclarations`) only until its first row creates its dictionary, which then keeps the label
names, the overflow label (`Shape`), the unit and the help text. `declare()` refuses any declaration that differs from
the first, and one for a metric `admitted()` already. A worker's declaration is a one-way message on the port its
reports use, so declaring before recording reaches main before the first report folds; a worker main did not spawn
(`spawnedByMain`) sends none, since nothing there would apply it; `write.ts` inlines that check because importing
`registeredOperations.ts` would load config before `analyticsEnabled` is read. Units convert only when
rendering (`formatSample`): folding stays in recorded units, and `le` strings are exact decimal shifts of the powers of
four (`shiftDecimal`), never float quotients, so alert rules can match them. Each `response_<status>` keeps its own
dictionary and cap and feeds the reserved `harper_response` family; a response histogram row is ignored, since a family
has one kind. Built-in families' unit-suffixed names (core's `BUILT_IN`, Pro's `describeBuiltInAnalytics`), and the
unitless built-ins' (`UNITLESS_HISTOGRAMS`, and `UNDECLARED_BUILT_IN` for those with nothing to declare), are reserved
(`ownerOf`) unless `/metrics` already reports the metric: the histogram's names, or the count and sum counters', as the
built-in records (`shapeOf`, whose other shape is refused, so a component's row cannot fix a built-in's kind; an
`unsampled` one refuses only histograms, since a row does not say whether its counts and measures are Harper's), and each
measure's counter names, which cover its gauge's, since a measure's kind is known only from its rows (only core's table
has measures). A custom declaration reserves nothing, so between custom
metrics the first admitted keeps a name and the other's family is left out with a warning (`collided`). Pinned by `declarations.test.js`.

### A credential-free scrape is granted by its listener, never by an address

`analytics.metricsPort` opens `server/metricsListener.ts`, a main-thread `node:http` server that calls
`scrapeRegisteredMetrics` directly. The socket a request arrived on is its only access control. A collector
outside the container is not a loopback peer, and a same-host TCP proxy makes any client look local, so an
address rule (`isLocalPeerAddress`, an allow-list) would fail open (harper#1879). The listener reads no
credentials, attaches no user and serves only `/metrics`. `main()` starts it, unawaited, after `startHTTPThreads`
returns, so every Harper listener, pool-owned ones included, wins a port collision. It closes through a shutdown
drain, since `closeServers` never sees it. A connection holds at most one scrape (`scraping`), until its response
settles, so pipelining cannot take every slot. A scrape slot (`MAX_CONCURRENT_SCRAPES`) frees when the source closes,
after the iterator's `return()` settles, not on the response: a response pipelined behind another has no socket, so
its close and `destroy()` are unreliable, and the connection's close or the deadline destroys the source directly. Pinned by `metricsListener.test.js` and `native-metrics-listener.test.ts`.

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

A reported entry marked `perThread: true` is rolled up per `(metric, path, method, type, threadId)` and stored as one row per thread with `thread` set, the way `path`, `method` and `type` are dimensions. `event-loop-delay` is recorded that way by every thread that has `perf_hooks.monitorEventLoopDelay` (Bun does not): a histogram at 20 ms (`server/eventLoopDelay.ts`). The flush reads and resets it before its first yield. A window that opens after an idle gap, more than `analyticsDelay` since the last flush, or at boot, resets it again, so a report's delay covers its own window and a stall during the gap is not reported (`server/DESIGN.md`); a window that opens sooner keeps the histogram, so under sustained load only the flush resets it. A reset discards the interval up to the next firing, so a stall that begins in the same loop turn as a reset is not measured, and if it runs past the deadline the report has no `event-loop-delay` entry. The flush reads one timer turn after its deadline, so a stall that began after the sampler's last firing and ran past the deadline is in that report. The sampled metrics in `PER_THREAD_METRICS` are additionally rolled up once per thread, across all their keys, under a second name (`duration` as `duration-by-thread`, with its `count` and count-weighted `mean`), never as extra rows of their own metric: a consumer that sums every `duration` row would double count. One row per thread per period keeps the cost bounded by the thread count rather than by the number of paths, methods and operation names, so there is no switch; the per-path detail for each thread is not kept. Rows stay flat scalars because the Grafana datasource's Go backend has no case for an object-valued attribute and panics on one.

`byThread` gauges still fold into one row (sum across threads, peaks per thread). The fold sums the measures the thread records carry and leaves `period` alone, so the row keeps the aggregation window instead of a zeroed `period`, and thread records are built without `threadId`, so the row carries no summed thread id.

## Aggregation folds each measure over only the samples that carry it (`resources/analytics/write.ts`)

A key's samples need not carry the same measures: callback metrics (`recordAction(fn)`) and
analytics listeners report whatever fields they have. `aggregation()` keeps, per fold target (an action, or one thread's record for `byThread`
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

The final main-thread analytics flush takes the last report into its window, which the exit drain stores when the store is its period's sink; with the table as sink, a period no cycle took before exit is lost with the process. `describe_metric` omits null-valued attributes from inferred metadata rather than describing unavailable scalar observations as objects; stored rows and `get_analytics` retain their null values.
