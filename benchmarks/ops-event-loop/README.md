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

M-series laptop (12 cores, load average 2–3 from other work), Node 26.13, RocksDB, one worker. Base is `9e6cc451e`; the branch is the event-loop budget change (harper#3241). Worst of three runs, same data:

| operation                                 | base block / non-GC | branch block / non-GC | base total | branch total |
| ----------------------------------------- | ------------------- | --------------------- | ---------- | ------------ |
| `search_by_value` `*`                     | 2.6 / 1.0 ms        | 5.0 / 5.0 ms          | 2,831 ms   | 348 ms       |
| `search_by_conditions`, indexed, no limit | 6.7 / 5.9 ms        | 5.4 / 5.4 ms          | 619 ms     | 647 ms       |
| `search_by_conditions`, unindexed         | 64.6 / 10.9 ms      | 3.4 / 3.2 ms          | 4,676 ms   | 788 ms       |
| `sql` `SELECT * FROM bench.big`           | 121.2 / 108.9 ms    | 7.9 / 6.0 ms          | 13,846 ms  | 1,509 ms     |
| `sql` `... ORDER BY score` (unindexed)    | 247.9 / 219.2 ms    | 196.6 / 174.4 ms      | 6,765 ms   | 1,671 ms     |
| `get_analytics`, no time window           | 6.0 / 6.0 ms        | 4.7 / 4.7 ms          | 3,130 ms   | 488 ms       |
| `get_analytics`, eight-day window         | 2.2 / 2.2 ms        | 4.6 / 4.6 ms          | 3,065 ms   | 407 ms       |
| `describe_all` / with `skip_record_count` | 0 / 0 ms            | 0 / 0 ms              | 515 / 0 ms | 515 / 0 ms   |

Across sessions the base `ORDER BY` block ranged 228–1,084 ms and the base unindexed scan's GC pauses 57–105 ms (a `setImmediate` and a Promise per row), against at most 6 ms of GC on the branch outside `ORDER BY`. The base `search_by_value` and `get_analytics` blocks are small because they paid a turn per row; the indexed `no limit` base block was bounded only by this client's socket applying backpressure. With the default `sql.allowFullScan: false` both SQL statements fall back to the legacy engine (`SQL engine v2 fallback` in the log); what remains of `ORDER BY` is AlaSQL's evaluation and sort over the fetched rows, single synchronous calls.

## Worker REST cost (`--rest-seconds`)

The same instance with `app/schema.graphql`'s exported `RestRows` table (10,000 rows), 16 keep-alive clients for 10 s per route, served by the worker. Three alternating rounds, req/s:

| route                               | base        | branch      |
| ----------------------------------- | ----------- | ----------- |
| `/RestRows/?category=c1&limit(100)` | 5,945–6,211 | 5,928–6,158 |
| `/RestRows/?id=ge=0&limit(100)`     | 1,065–1,169 | 4,899–4,935 |

The indexed route is the one with no per-row turn on base, so any per-row check is pure added cost there; it is inside run-to-run noise because the per-row clock read in the record transform and serializer runs only on the main thread (one read per row there measured about 4% of this route). The primary-key route paid a `setImmediate` per row on base.
