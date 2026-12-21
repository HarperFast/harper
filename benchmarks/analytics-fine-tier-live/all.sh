#!/usr/bin/env bash
# Every measurement of harper#5438's fine-tier comparison, in the order the PR reports them. About 2.5 hours.
# Run from the repository root after `npm run build`, under the benchmark lock:
#   ~/dev/scripts/bench-run --name fine-tier --bench-cpus 0-11 -- bash benchmarks/analytics-fine-tier-live/all.sh
set -euo pipefail
out=${FINE_TIER_OUT:-fine-tier-results}
mkdir -p "$out"
# in process, Harper's main-thread code alone, on cores 0-7
FINE_BENCH_ONLY=fast,disk,heap taskset -c 0-7 npx mocha benchmarks/analytics-fine-tier.cjs | tee "$out/in-process.log"
FINE_BENCH_ONLY=paced taskset -c 0-7 npx mocha benchmarks/analytics-fine-tier.cjs | tee "$out/paced.log"
FINE_BENCH_ONLY=disk FINE_BENCH_DISK_MS=5000 taskset -c 0-7 npx mocha benchmarks/analytics-fine-tier.cjs | tee "$out/disk-5s.log"
# live: Harper on cores 0-7, its HTTP load on 8-11
node benchmarks/analytics-fine-tier-live/run.mjs --phase load | tee "$out/live-load.log"
node benchmarks/analytics-fine-tier-live/run.mjs --phase load --designs A-5s --scales 76:9,764:238 | tee "$out/live-load-5s.log"
node benchmarks/analytics-fine-tier-live/run.mjs --phase loss,read | tee "$out/live-loss-read.log"
