# Main-thread event-loop blocks from operations-API reads

Operations-API requests on the operations domain socket are served by the main thread, which also runs analytics aggregation and answers the metrics scrape. `run.mjs` measures how long each read operation holds that thread at a time.

## What it runs

`run.mjs` boots Harper from `dist/` with one worker and preloads `probe.cjs` into it (`NODE_OPTIONS=--require`). On the main thread only, the probe ticks a 1 ms interval, records every gap between ticks longer than 2 ms, subtracts the garbage-collection pauses that overlap each gap (`PerformanceObserver` `gc` entries), and answers on its own domain socket, also served by the main thread. The driver seeds `bench.big` (200,000 rows; `category` indexed, `score`, `label` and `payload` not) and 200,000 `system.hdb_analytics` rows over seven days, through `app/` because the operations API refuses writes to `system`. It then calls each operation over the operations domain socket and reports, worst of `--repeat` runs:

- **max block**: the longest gap between ticks, so a whole event-loop iteration (an I/O phase and a check phase can each hold a slice), plus up to 1 ms of timer granularity;
- **max non-GC block**: the same gap minus the GC pauses inside it;
- **max ping**: the longest round trip of a request to the probe socket sent every 5 ms while the operation runs, which is what a metrics scrape sees.

```
npm run build
node benchmarks/ops-event-loop/run.mjs                       # all operations, 3 runs each
node benchmarks/ops-event-loop/run.mjs --only sql --profile /tmp/profiles   # CPU profile of one run per operation
node benchmarks/ops-event-loop/run.mjs --rest-seconds 10     # worker REST throughput instead (see below)
```

`--harper <path>` runs another build (another checkout's `dist/bin/harper.js`); `--root` keeps the seeded data between runs; `--config '<json>'` merges into the instance config (for example `{"sql":{"allowFullScan":true}}`); `--case '<operation json>'` measures arbitrary operations instead of the built-in list; `--no-pings` drops the probe round trips, for comparing total times. A `--profile` file carries the probe's long gaps on the profiler's clock, so the samples inside a gap can be attributed to it.

## Result, 2026-11-28

M-series laptop (12 cores, load average 1–3 from other work), Node 26.13, RocksDB, one worker. Base is `efe037033`, the branch's merge base; the branch is the event-loop budget change (harper#3241). Worst of three runs on seeded roots, same data:

| operation                                 | base block / non-GC | branch block / non-GC | base total | branch total |
| ----------------------------------------- | ------------------- | --------------------- | ---------- | ------------ |
| `search_by_value` `*`                     | 2.6 / 0.9 ms        | 5.1 / 5.1 ms          | 2,839 ms   | 344 ms       |
| `search_by_conditions`, indexed, no limit | 7.9 / 7.9 ms        | 8.7 / 8.7 ms          | 606 ms     | 641 ms       |
| `search_by_conditions`, unindexed         | 3.2 / 3.2 ms        | 3.5 / 3.5 ms          | 4,400 ms   | 787 ms       |
| `sql` `SELECT * FROM bench.big`           | 120.4 / 108.1 ms    | 7.5 / 6.0 ms          | 13,861 ms  | 1,518 ms     |
| `sql` `... ORDER BY score` (unindexed)    | 226.5 / 197.0 ms    | 279.8 / 188.6 ms      | 6,609 ms   | 1,756 ms     |
| `get_analytics`, no time window           | 5.9 / 5.9 ms        | 4.6 / 4.6 ms          | 3,119 ms   | 482 ms       |
| `get_analytics`, eight-day window         | 0 / 0 ms            | 4.7 / 4.6 ms          | 3,043 ms   | 403 ms       |
| `describe_all` / with `skip_record_count` | 0 / 0 ms            | 5.1 / 5.1 ms          | 515 / 0 ms | 161 / 1 ms   |

A block of up to about 5 ms is one event-loop iteration holding two slices: a reader resumed in the I/O phase (by its socket draining) finishes its drained run's budget, and the check phase then resumes a paused reader for one more. The base `search_by_value`, unindexed and `get_analytics` blocks are small because they paid a turn per row. The indexed `no limit` case has no per-row turn on base either, and on both builds its longest block is one synchronous RocksDB read of a record (RocksDB tables always read synchronously, `loadLocalRecord`), about 5 ms of `PrimaryRocksDatabase` `#withEntry` self time in a profile, plus a slice: across fifteen branch runs its worst of five ranged 6.9–9.0 ms. With the default `sql.allowFullScan: false` both SQL statements fall back to the legacy engine (`SQL engine v2 fallback` in the log); what remains of `ORDER BY` is AlaSQL's evaluation and sort over the fetched rows, single synchronous calls, and its block ranged 196–312 ms on the branch and 226–1,100 ms on base across sessions. The record count `describe_all` takes paid a turn per entry on base, so its half-second check stopped it at an estimate; on the branch it pauses on the budget and finishes its counts exactly, inside that check. Runs on freshly seeded roots add 57–144 ms GC pauses to the unindexed and `get_analytics` cases on both builds.

## Worker REST cost (`--rest-seconds`)

The same instance with `app/schema.graphql`'s exported `RestRows` (10,000 rows) and `RestGroup` (100 groups of 100 rows) tables on a mount with `exactCount` enabled, 16 keep-alive clients for 8 s per route, served by the worker. Runs alternate base, branch, branch, base (a gap whose sign flips with the order is drift); req/s of the final code:

| route                                                      | base          | branch        |
| ---------------------------------------------------------- | ------------- | ------------- |
| `/RestRows/?category=c1&limit(100)`                        | 5,834–6,023   | 5,799–6,016   |
| `/RestRows/?category=c1&score=gt=0.5&limit(100)`           | 3,450–3,476   | 3,421–3,446   |
| `/RestRows/?category=c1&limit(100)`, `Prefer: count=exact` | 2,168–2,321   | 2,022–2,268   |
| `/RestGroup/?kind=k&select(id,rows{id,score})&limit(5)`    | 1,904–1,932   | 1,890–1,947   |
| `/RestRows/?id=ge=0&limit(100)`                            | 1,025–1,115   | 4,106–4,409   |
| `/RestRows/5`                                              | 33,521–33,660 | 33,415–33,679 |

The first four routes take no per-row turn on base, so any per-row check is pure added cost there: an indexed lead, a filter on an unindexed attribute, an exact count over 500 matches, and 500 relationship candidates per request. Across two base-branch-branch-base sets their means differ by −0.7% and −1.5%, −0.9%, −2.2% and −0.6%, and +0.2%, inside each build's own run-to-run spread; every exact-count response carried the full total (`Content-Range` ending `/500`), which the driver checks. A worker reads the clock on every 32nd check: a check there costs about 1.7 ns, against 22 ns for one with a clock read (every check on the main thread), and one clock read per row measured about 4% of the indexed route. A closure call per row to test for a finished search measured about 1.5% of the filtered route, so that latch is a local flag the search's `onDone` sets. The primary-key route paid a `setImmediate` per row on base.
