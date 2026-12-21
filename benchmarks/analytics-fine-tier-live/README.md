# Analytics fine-tier measurement (harper#5438)

What a stored finest tier of the analytics history store costs, against today's period fold. The prototype is
`resources/analytics/fineTier.ts`, off unless `HARPER_ANALYTICS_FINE_TIER` holds its JSON config
(`{"mode":"base","ms":1000}` is design A, `"side"` is design B). It is a measurement prototype and is not meant to merge.

- `../analytics-fine-tier.cjs` (mocha): the real report fold, runner, encode, append and rollup in one process on a
  synthetic clock (`fast`), in real time (`paced`), disk and purge for 1 h and 24 h of entries (`disk`), and heap.
- `run.mjs`: Harper from `dist/` with 4 workers, 10,000 requests a second from `load.mjs` over 9 or 238 routes
  (76 or 764 series per period, from the `calibrate` phase), `probe.cjs` on the main thread. Phases: `load` (main-thread
  time, event-loop delay, per-second count spread), `loss` (SIGKILL and clean stop, client 2xx against stored counts
  after a restart), `read` (`get_analytics` over 5 min and 59 min at 1 s, from a store `seed.cjs` filled with an hour
  of real entries).

Everything, in one command (about 2.5 hours; `npm run build` first):

```
~/dev/scripts/bench-run --name fine-tier --bench-cpus 0-11 -- bash benchmarks/analytics-fine-tier-live/all.sh
```

Results are `RESULT {json}` lines. The PR that adds this directory reports them.
