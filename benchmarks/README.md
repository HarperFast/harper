# Harper benchmarks

This directory contains single-node storage and throughput benchmarks for Harper.

| Benchmark           | File                                                           | What it measures                                                                                                |
| ------------------- | -------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------- |
| YCSB                | `ycsb/`                                                        | Standard CRUD workloads (A–F) across the REST interface                                                         |
| HNSW search         | `hnsw-search.js`                                               | In-memory vector index search latency and recall                                                                |
| Full-text analytics | `fulltext-analytics.mjs`                                       | Paired collection-disabled/enabled cost through real Tables, native indexes and analytics persistence           |
| **Indexed-write**   | `indexed-write/`                                               | Write throughput at 0 / 3 / 5 secondary indexes (**ST-2**)                                                      |
| **TTL-churn**       | `ttl-churn/`                                                   | Storage size stability under continuous insert-with-TTL (**ST-1**)                                              |
| **Concurrent R+W**  | `concurrent-rw/`                                               | Read p99 under mixed concurrent writes on a highly-indexed table (**ST-5**)                                     |
| Hot-key commit      | `hot-key-commit/`                                              | Commit throughput, latency and retries per commit when audited transactions contend on a few keys               |
| **SQL engine A/B**  | `sql-engine/`                                                  | New (Resource-API) vs legacy SQL engine latency, per query shape                                                |
| **Compression**     | `compression/`                                                 | RocksDB codec comparison: on-disk size and throughput per codec                                                 |
| WebSocket scale     | [`ws-scale/`](ws-scale/README.md)                              | Memory and CPU per WebSocket connection, subscription and delivered message; write rates that drive fan-out     |
| Unix socket REST    | [`uds-rest/run.mts`](uds-rest/run.mts)                         | REST GET/PUT throughput, Harper CPU per request and p99 over the per-worker socket mirrors, uWS against Node    |
| Lockdown            | `lockdown/`                                                    | Per-mode `applications.lockdown` cost in a worker: holey-array string building, msgpackr decode                 |
| Full-text admission | [`full-text-admission.cjs`](full-text-admission.cjs)           | Table query preparation with optional scoring and per-field authorization                                       |
| Ops-API event loop  | [`ops-event-loop/`](ops-event-loop/README.md)                  | Longest main-thread event-loop block per operations-API read over the domain socket; worker REST cost           |
| Row access          | [`row-access.cjs`](row-access.cjs)                             | Per-request cost of `@rowAccess`: scoped one-row reads, serialization and super-user reads beside it            |
| Write authorization | [`write-authorization.bench.js`](write-authorization.bench.js) | Authorized single-record writes, publish, and array PUT per row; `npx mocha` it on a base and a candidate build |

The three new benchmarks (ST-1, ST-2, ST-5) address gaps called out in §6.3 of the
Harper Release Testing Strategy and §5 of the v5 Integration Test Plan.

## Trend dashboard

Runs of the YCSB workload (`ycsb-nightly.yml`) and the ST-1/ST-2/ST-5 storage benchmarks
(`perf-benchmarks-nightly.yml`) on `main` push their results via
[`github-action-benchmark`](https://github.com/benchmark-action/github-action-benchmark)
to the `gh-pages` branch, published at **https://harperfast.github.io/harper/**. Each
workflow auto-pushes only at its publishing scale (`--scale=nightly` for the storage
benchmarks; `standard` with the default workloads for YCSB), so a manual `workflow_dispatch`
at another scale stays out of the trend history. Neither alerts on a regression. At its
publishing scale, each workflow's job summary compares a run with the newest entry from a
different commit instead.

## Prerequisites

```sh
npm run build   # builds dist/bin/harper.js which all benchmarks spawn
```

On macOS/Windows, set up loopback addresses once (Linux has them by default):

```sh
npx harper-integration-test-setup-loopback
```

---

## Full-text analytics (`fulltext-analytics.mjs`)

Run manually after `npm run build`, with the optional `@harperfast/fulltext` native
package installed on a supported platform. The runner starts isolated Mocha children
using Harper's test fixtures and RocksDB. It does not start a REST server or require
loopback setup. Each pair alternates which profile runs first.

### Short smoke (not performance qualification)

```sh
node benchmarks/fulltext-analytics.mjs --duration 1000 --indexes 1 --pairs 1 --interval 1000 --output benchmarks/fulltext-analytics/results/smoke-01
```

### Full-cadence comparison (about five minutes)

```sh
node benchmarks/fulltext-analytics.mjs --output benchmarks/fulltext-analytics/results/paired-01
```

| Flag            | Default  | Meaning                                                                                   |
| --------------- | -------- | ----------------------------------------------------------------------------------------- |
| `--duration`    | `70000`  | Measured milliseconds per profile; 100–3600000                                            |
| `--indexes`     | `4`      | Audited product Tables with native full-text indexes; 1–16                                |
| `--pairs`       | `2`      | Disabled/enabled pairs; 1–10                                                              |
| `--interval`    | `60000`  | Telemetry collection interval in milliseconds; 1000–2147483647                            |
| `--maxIndexLag` | `0`      | Allowed index lag in milliseconds; 0–60000. Zero waits up to 5000 ms for index freshness. |
| `--output`      | Required | Fresh or empty artifact directory; existing nonempty directories are rejected             |

The ignored `benchmarks/fulltext-analytics/results/` directory holds generated
manifests, child logs, results and comparisons, including failure evidence. Choose
a new run subdirectory each time. Custom output paths are supported; keep them
outside the checkout or add a suitable ignore rule before running. Do not commit
generated output or test databases.

Compare throughput, API latency, CPU, event-loop delay, RSS and exported/persisted
rows with identical settings on the same host. Both profiles use the pinned fulltext;
this does not measure the engine upgrade's always-on accounting cost. Histograms
and snapshot-byte observations remain off. Short runs report
`qualificationSufficient: false`; full-cadence runs require at least 60000 ms and
one collection interval plus 1000 ms. Even sufficient runs are finite local
evidence, not production or sustained-memory qualification. This benchmark is not
part of CI or the trend dashboard.

---

## ST-2 — Indexed-write throughput (`indexed-write/`)

Measures write ops/sec on three table variants:

| Table      | Secondary indexes    |
| ---------- | -------------------- |
| `baseline` | 0 (primary key only) |
| `indexed3` | 3 `@indexed` fields  |
| `indexed5` | 5 `@indexed` fields  |

Reports ops/sec per variant and the ratio vs. the unindexed baseline.

### Quick run (default, ~30 s)

```sh
node benchmarks/indexed-write/run.mts
```

### Nightly run (1 M records)

```sh
node benchmarks/indexed-write/run.mts --scale=nightly
```

### All flags

| Flag                | Default (quick) | Nightly   | Description                                                      |
| ------------------- | --------------- | --------- | ---------------------------------------------------------------- |
| `--scale`           | `quick`         | `nightly` | Preset (sets records, concurrency, and warmup defaults)          |
| `--records`         | 5 000           | 1 000 000 | Measured inserts per variant                                     |
| `--concurrency`     | 16              | 64        | In-flight requests                                               |
| `--engine`          | `rocksdb`       | `rocksdb` | Storage engine                                                   |
| `--threads`         | 4               | 4         | Harper worker threads                                            |
| `--instance-warmup` | 500             | 2 000     | Untimed requests fired before any variant to heat JIT/pool/cache |
| `--variant-warmup`  | 200             | 1 000     | Untimed requests at the start of each variant (discarded)        |

Individual flags override the scale preset. Pass `--instance-warmup=0 --variant-warmup=0` to
disable warmup (not recommended — results will be biased by cold-start ordering effects).

### Parseable output lines

```
INDEXED_WRITE_RESULT variant=baseline ops_per_sec=NNN
INDEXED_WRITE_RESULT variant=indexed3  ops_per_sec=NNN ratio_vs_baseline=N.NNN
INDEXED_WRITE_RESULT variant=indexed5  ops_per_sec=NNN ratio_vs_baseline=N.NNN
```

---

## ST-1 — TTL-churn / map-size growth (`ttl-churn/`)

Runs a sustained insert-with-TTL workload and samples the on-disk data directory
size at `--sample-every` seconds. Asserts (and reports) that storage stays bounded:
the final size must remain ≤ 150% of the halfway-point size, meaning Harper's TTL
eviction and compaction are reclaiming space.

**Do not run the nightly scale locally — it takes 30+ minutes.** Use the quick
default for local validation.

### Quick run (default, ~30 s)

```sh
node benchmarks/ttl-churn/run.mts
```

### Nightly run (1 M records × 60 s TTL × 30 min)

```sh
node benchmarks/ttl-churn/run.mts --scale=nightly
```

### All flags

| Flag             | Default (quick)   | Nightly          |
| ---------------- | ----------------- | ---------------- |
| `--scale`        | `quick`           | `nightly`        |
| `--records`      | 10 000 (per wave) | 1 000 000        |
| `--ttl`          | 60 s              | 60 s             |
| `--duration`     | 30 s              | 1 800 s (30 min) |
| `--concurrency`  | 32                | 64               |
| `--sample-every` | 5 s               | 60 s             |
| `--engine`       | `rocksdb`         | `rocksdb`        |
| `--threads`      | 4                 | 4                |

### Parseable output lines

```
TTL_CHURN_SAMPLE elapsed_s=NNN dir_bytes=NNN records_inserted=NNN
TTL_CHURN_RESULT duration_s=NNN peak_bytes=NNN final_bytes=NNN total_inserts=NNN bounded=true|false
```

---

## ST-5 — Concurrent read+write (`concurrent-rw/`)

Seeds a table with `--seed-records` records, then concurrently runs:

- **N readers** (`--readers`) issuing multi-condition queries against 5 `@indexed` fields
- **M writers** (`--writers`) inserting new records at full speed

Reports read latency (p50, p95, p99, max) and checks p99 against a configurable
ceiling (`--p99-ceiling-ms`, default 200 ms).

### Quick run (default, ~30 s total)

```sh
node benchmarks/concurrent-rw/run.mts
```

### Nightly run (200 k records, 120 s)

```sh
node benchmarks/concurrent-rw/run.mts --scale=nightly
```

### All flags

| Flag                 | Default (quick) | Nightly   |
| -------------------- | --------------- | --------- |
| `--scale`            | `quick`         | `nightly` |
| `--seed-records`     | 2 000           | 200 000   |
| `--duration`         | 15 s            | 120 s     |
| `--readers`          | 4               | 16        |
| `--writers`          | 2               | 8         |
| `--p99-ceiling-ms`   | 200             | 200       |
| `--load-concurrency` | 32              | 32        |
| `--engine`           | `rocksdb`       | `rocksdb` |
| `--threads`          | 4               | 4         |

### Parseable output line

```
CONCURRENT_RW_RESULT read_ops=NNN write_ops=NNN read_p50_ms=N.N read_p95_ms=N.N read_p99_ms=N.N p99_ceiling_ms=NNN ceiling_ok=true|false
```

---

---

## Hot-key commit contention (`hot-key-commit/`)

Each request is one transaction that reads and increments a `Counter` record on an audited table.
`hot1`/`hot4` touch 1 or 4 records out of 32, so concurrent commits conflict and Harper retries them;
`cold1`/`cold4` draw from 100 000 records as a control. Reports commits/s, request latency (p50, p99,
p99.9, max) and retries per commit (the native transaction handle's own retry count, returned by the
resource; RocksDB only, `n/a` on LMDB), and checks that every key's final count equals the increments
the client saw acknowledged. Exits 1 when that check fails in `add` mode or a window has no commits.

```sh
node benchmarks/hot-key-commit/run.mts                       # 4 threads, all workloads
node benchmarks/hot-key-commit/run.mts --threads=8 --workloads=hot1,hot4
```

| Flag                | Default                 | Description                                                          |
| ------------------- | ----------------------- | -------------------------------------------------------------------- |
| `--threads`         | 4                       | Harper worker threads                                                |
| `--concurrency`     | 16 × threads            | Closed-loop in-flight requests                                       |
| `--client-threads`  | 4                       | Load-generator worker threads                                        |
| `--duration`        | 10 s                    | Measured window per workload                                         |
| `--warmup`          | 3 s                     | Unmeasured load before each window                                   |
| `--workloads`       | `hot1,hot4,cold1,cold4` | Workloads to run, in order                                           |
| `--mode`            | `add`                   | `add` = `addTo(1)`; `set` = write read value + 1 (lossy, diagnostic) |
| `--hot-keys`        | 32                      | Size of the hot key set                                              |
| `--cold-keys`       | 100 000                 | Records seeded (the cold key set)                                    |
| `--label`           | —                       | Free-form label echoed in the result line                            |
| `--engine`          | `rocksdb`               | Storage engine (`HARPER_STORAGE_ENGINE`)                             |
| `--startup-timeout` | 120 000 ms              | Harper startup timeout                                               |

### Parseable output line

```
HOT_KEY_COMMIT_RESULT label=… workload=hot1 mode=add threads=N concurrency=N commits=N commits_per_sec=N p50_ms=N.NN p99_ms=N.NN p999_ms=N.NN max_ms=N.NN retries=N retries_per_commit=N.NNN max_retries=N errors=N counts_ok=true|false|inconclusive harper_threads_seen=N client_elu=N.NN
```

---

## SQL engine A/B (`sql-engine/`)

Compares the new Resource-API SQL engine against the legacy engine on the
same query battery. Addresses PLAN.md phase-5 item 6 (perf budget `<=` legacy) and
the "regression on tiny queries" risk.

Engine selection is process-global (`HARPER_SQL_ENGINE`), so the benchmark boots
**two** instances with identical config/fixture/seed — one `legacy`, one `new` —
and interleaves the two at the **iteration** level (legacy, new, legacy, new...).
A block design would charge any machine drift entirely to whichever engine ran
during it; alternating cancels the drift in the ratio.

The new side runs `new`, not `auto`, on purpose: `auto` silently falls back to
legacy on an unplannable query, so timing `auto` would benchmark legacy twice and
report it as parity. Under `new`, an unplannable query surfaces as `UNSUPPORTED`.

Every query is result-parity checked (row count + normalized digest) across the two
engines before its timings count; a divergence is reported as `MISMATCH` and
excluded (its timing would be meaningless).

### Quick run (default, ~2 min)

```sh
node benchmarks/sql-engine/run.mts
```

### All flags

| Flag           | Default (quick) | Nightly   | Description                               |
| -------------- | --------------- | --------- | ----------------------------------------- |
| `--scale`      | `quick`         | `nightly` | Preset (records + iterations + warmup)    |
| `--records`    | 10 000          | 200 000   | Seeded rows                               |
| `--iterations` | 40              | 200       | Timed iterations per query **per engine** |
| `--warmup`     | 10              | 30        | Untimed iterations per query per engine   |
| `--filter`     | (none)          | (none)    | Only run queries whose name contains this |
| `--engine`     | `rocksdb`       | `rocksdb` | Storage engine                            |
| `--threads`    | 4               | 4         | Harper worker threads per instance        |

### Parseable output lines

```
SQL_ENGINE_RESULT query=pk-lookup rows=1 legacy_p50_ms=N.NN new_p50_ms=N.NN ratio=N.NN status=ok
SQL_ENGINE_SUMMARY queries=N faster=N slower=N even=N unsupported=N mismatch=N error=N geomean_ratio=N.NN
```

`ratio` is new/legacy p50 — **below 1.0 means the new engine is faster**.

### Interpreting

- **The ratio is a function of table size, not a fixed speedup.** Legacy full-scans
  anything it cannot serve from an index, so its time grows with `--records` while
  the new engine's index-served plans stay flat. `pk-range-small` (10 rows) measures
  6 / 34 / 130 ms on legacy at 1k / 10k / 40k rows against a flat ~1.5 ms on the new
  engine. Always report the ratio _with_ the record count.
- **Compare against the printed HTTP + ops-API floor** (~0.35 ms). A query whose
  engine time is near the floor is dominated by transport, so its ratio is
  compressed toward 1.0 — that is not evidence the engines are equivalent.
- `like-unindexed` is expected to be `UNSUPPORTED`: no index driver, so `new`
  rejects and production `auto` routes it to legacy. It documents the fallback
  boundary.

## Notes on interpreting results

- **Indexed-write ratios** near 1.0 at small scale are expected: with 5 k records the
  index overhead is small relative to HTTP latency, so ratios of 0.95–1.05 are normal
  noise. The regression signal is a large ratio _increase_ between runs on the same
  machine, not the absolute number. The benchmark uses an instance-level warmup and a
  per-variant warmup to eliminate cold-start ordering bias; without warmup, `baseline`
  (measured first) would absorb JIT/connection-pool/cache costs and appear artificially
  slow, inverting the expected ordering.
- **TTL-churn `bounded=false`** at quick scale can be a false alarm if the TTL has not
  expired yet (60 s TTL in a 30 s run). The nightly 30-min run is the definitive gate.
- **Concurrent-rw p99** at quick scale reflects the cost of multi-condition index scans
  over 2 k records on a warmed instance — expect it to be higher than on a nightly run
  with 200 k records cached.
- All three benchmarks write a machine-parseable `RESULT` line to stdout; a future
  regression gate can `grep` this line and diff against a stored baseline.

---

## Compression — RocksDB codec comparison (`compression/`)

Compares the RocksDB block/blob codecs on identical data and an identical workload. Compression
is a per-column-family property that RocksDB fixes while the family is open, so each codec gets
its own Harper instance on a fresh data directory.

**Run manually.** This benchmark is not part of [`perf-benchmarks-nightly.yml`](../.github/workflows/perf-benchmarks-nightly.yml),
which runs only `indexed-write`, `ttl-churn` and `concurrent-rw`, and it publishes no trend data. Run it by hand with the commands below.

```sh
node benchmarks/compression/run.mts                                   # 200k records, realistic data
node benchmarks/compression/run.mts --scale=large --dataset=both      # 1M records, + incompressible control
node benchmarks/compression/run.mts --codecs=none,zstd --records=500000
```

The codec is selected with `storage.rocks.compression`, which the runner sets per instance.

Two measurement details worth knowing before reading the output:

- **Instances are installed outside `os.tmpdir()`.** That is tmpfs on most Linux hosts, which would
  make every reported byte a memory measurement. The runner pins the install parent under `$HOME`;
  override with `HARPER_INTEGRATION_TEST_INSTALL_PARENT_DIR`.
- **Sizes are as the workload left them, not a compacted steady state.** Nothing outside the process
  can force a RocksDB compaction (`storage.compactOnStart` is an LMDB copy-compact and does nothing
  for RocksDB stores), so the update phase's obsolete versions are present in every codec's number.
  Codec-to-codec comparison is sound; the absolute ratio against logical bytes is inflated.

Only SST and blob bytes carry the codec — the write-ahead log, the transaction log and
MANIFEST/OPTIONS do not — so they are reported separately rather than folded into the ratio.

Runs are single-sample and in fixed codec order, and REST-layer throughput on this workload varies
enough between runs to swamp the codec differences; treat the size columns as the reliable output
and re-run with `--codecs` reordered before drawing throughput conclusions.

A run whose instance shed load (Harper answers 503 once commits back up past
`storage.maxTransactionQueueTime`) is marked `INVALID` rather than reported, because its on-disk
size is missing whatever never landed and would read as a spectacular compression win. Because size
is the primary result, mutating requests are held to **zero** failures; reads and scans, which
cannot change what is stored, keep a tolerance (`--max-error-rate`).

Shutdown is likewise gated: sizes are measured after Harper exits, and a final memtable flush cut
short by `SIGKILL` loses SST bytes the benchmark would report as the codec being smaller. The runner
gives shutdown `--shutdown-grace` (default 120s) and fails the run if the process had to be killed.

## Full-text query admission

Run the opt-in [Table admission benchmark](full-text-admission.cjs) from the repository root:

```sh
npm ci
npm run build
node node_modules/mocha/bin/mocha.js benchmarks/full-text-admission.cjs
```

The repository Mocha configuration supplies an isolated per-process database root and exposes
GC. The benchmark uses the existing test native binding to make an index ready, then calls the
real compiled `Table._prepareQueryConditions` with an explicit attribute permission allowlist
that permits every indexed field. It does not measure denied-field handling. It does not
measure the native search engine. Use the default RocksDB engine; unset any inherited `HARPER_STORAGE_ENGINE=lmdb` override.
No running Harper installation or loopback setup is needed.

Each request is fresh. Cases combine 2 or 16 source fields, 0/1/32/127 optional clauses, and
default or explicit optional-clause fields. The zero-clause control runs once per field width.
Each case warms up for 1,000 iterations, then runs five samples of 5,000 iterations; sample
order reverses on alternate rounds. GC runs before each sample when available. `ADMISSION`
JSON lines report runtime/platform, every sample, and the median microseconds per request.

Timing includes request construction and a clause-count assertion. It excludes index setup,
query compilation, reader acquisition, native execution, networking, concurrent requests and the forced GC before samples; allocation
and in-sample GC costs are not separately measured. These sample means are not request p99
latencies, and this is not an end-to-end or gating regression benchmark.

Historical scratch-run medians on macOS ARM64, Node 24.16.0, at `3d4a1dc58`:

| Source fields | Optional clauses | Default fields (µs) | Explicit fields (µs) |
| ------------- | ---------------- | ------------------- | -------------------- |
| 2             | 1                | 0.59                | 1.07                 |
| 2             | 32               | 5.09                | 9.07                 |
| 2             | 127              | 17.62               | 27.47                |
| 16            | 1                | 1.42                | 3.61                 |
| 16            | 32               | 25.02               | 74.46                |
| 16            | 127              | 99.02               | 279.33               |

Other tests were active during that run; the last case ranged from 168–573 µs across samples.
Treat these as observations, not performance thresholds. Compare revisions using the same
benchmark, runtime and machine under similar load, retaining all samples. Older revisions
without optional scoring cannot provide an equivalent baseline for those cases.

### Predicate-local lookup reuse comparison

On 2026-11-03, three fresh-process runs per revision compared `3d1fcc45b` with
the initial predicate-local lookup reuse change at `78cfe495d`. Node 24.16.0, macOS ARM64; the committed
benchmark and sample counts above were unchanged. Values are medians of the three
process medians; brackets span process medians, not individual request latencies.

| Fields | Optional clauses | Mode     | Before µs [range]       | After µs [range]       |
| ------ | ---------------- | -------- | ----------------------- | ---------------------- |
| 2      | 0                | default  | 0.308 [0.300–0.309]     | 0.321 [0.319–0.331]    |
| 2      | 1                | default  | 0.617 [0.555–0.659]     | 0.624 [0.610–0.644]    |
| 2      | 1                | explicit | 0.671 [0.669–0.800]     | 0.750 [0.748–0.806]    |
| 2      | 32               | default  | 4.534 [4.163–4.575]     | 4.128 [4.034–4.272]    |
| 2      | 32               | explicit | 7.107 [6.646–7.120]     | 5.484 [5.336–5.500]    |
| 2      | 127              | default  | 14.038 [14.029–14.225]  | 13.034 [12.579–13.558] |
| 2      | 127              | explicit | 23.398 [23.179–24.630]  | 19.270 [19.175–20.052] |
| 16     | 0                | default  | 0.427 [0.386–0.435]     | 0.366 [0.351–0.371]    |
| 16     | 1                | default  | 0.922 [0.914–0.994]     | 0.883 [0.860–0.908]    |
| 16     | 1                | explicit | 1.650 [1.585–1.678]     | 1.620 [1.580–1.640]    |
| 16     | 32               | default  | 8.856 [8.374–9.370]     | 6.197 [6.062–6.313]    |
| 16     | 32               | explicit | 25.441 [22.854–27.745]  | 17.021 [16.875–17.382] |
| 16     | 127              | default  | 31.564 [29.443–33.220]  | 21.422 [20.920–22.034] |
| 16     | 127              | explicit | 96.189 [86.629–103.473] | 63.421 [62.932–64.816] |

The 16-field/127-clause cases improved 32% (default) and 34% (explicit). The
2-field/1-explicit-clause case increased 0.079 µs with overlapping process ranges.
The 2-field/0-clause case also rose 4% (0.013 µs), with non-overlapping process ranges,
and 2-field/1-default rose 0.007 µs with overlapping ranges. These sequential runs
do not establish the cause of small changes or a universal improvement. All six runs passed.

Separate Node inspector CPU/allocation sampling covered 364,000 requests per
revision, including warmup and setup/teardown. Sampling included collected objects
and estimated 29% less cumulative allocation; these are statistical estimates, not
retained heap sizes. Observed minor GC fell from 517 events/84 ms to 360/50 ms.
Major GC totals include 70 forced benchmark collections and are not production GC
costs. Instrumented timings are excluded from the table above.

A separate deployed smoke comparison used two documents, four indexed fields,
HTTP QUERY and operations, concurrency 1/4, and 1/32/127 optional clauses. Each
revision returned valid rankings for 4,608 measured requests plus 1,152 warmups.
The test raised query limits to 1,024 terms/4,096 clauses so these expanded queries
were admissible; it used admin credentials and does not measure restricted-user
authorization overhead. At concurrency 4 with 127 clauses, HTTP medians moved
2.816→2.720 ms (default fields) and 2.831→2.692 ms (explicit); operations medians
moved 2.861→2.676 ms and 2.813→2.677 ms. One small operations case rose
0.522→0.622 ms while p95 stayed near 1.91 ms. Separate localhost runs and ambient
load limit causal attribution; these are bounded smoke observations, not
catalog-scale throughput or production latency guarantees.

## Row access (`row-access.cjs`)

Run the opt-in [`@rowAccess` benchmark](row-access.cjs) from the repository root, after `npm ci` and `npm run build`:

```sh
node node_modules/mocha/bin/mocha.js benchmarks/row-access.cjs
```

It measures REST-shaped requests (`checkPermission`, response serialized) through real Tables in one process, in groups whose arms must send the same response:

- a one-row search as a provider principal scoped by `@rowAccess`, against the same row found by an explicit `ownerId` condition, with principals cached, past the 1,000-principal cache, and rebuilt per request as a session cookie's are (from a session row the record cache serves, and from one decoded again);
- a point get of a principal's own row;
- `toJSON` on records with an `@enumerable` relationship, with and without some other table declaring rules;
- a super-user get and search through an `@enumerable` relationship into a table with and without rules.

Arms alternate order each round, and each non-baseline arm reports its median delta paired by round, so drift during a round hits both arms. `ROW_ACCESS_BENCH_ROUNDS` (15) and `ROW_ACCESS_BENCH_ITERATIONS` (2000) size a run. On a build without `@rowAccess` it runs only the baseline arms, which compares the two builds' shared paths. Use the default RocksDB engine on a quiet host; no running Harper or loopback setup is needed.
