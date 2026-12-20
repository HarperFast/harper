---
section: 'Analytics'
---

### Analytics Are Aggregated in Memory, and `hdb_raw_analytics` Is No Longer Written

Harper no longer stores each thread's per-second analytics report. The main thread adds every report to the current aggregation period in memory and writes the period's rows to `hdb_analytics` as before, so the aggregate rows and `get_analytics`, `list_metrics` and `describe_metric` are unchanged. This removes a system-database write for every thread every second, and the read of those records back at every aggregation.

**`hdb_raw_analytics` receives no new entries.** The table stays in the `system` database and is empty: the first time it starts, v5.5.0 removes the entries an earlier version left. Anything that reads the table sees no new rows, including the opt-in raw-table mode of the external [Prometheus exporter](https://github.com/HarperFast/prometheus-exporter). Read per-period values with `get_analytics` or from `hdb_analytics`, and scrape Harper's own metrics endpoint, new in this release ([harper#5585](https://github.com/HarperFast/harper/pull/5585)), in place of that mode. Per-second values are no longer kept: one-second queue-depth peaks, per-path durations for each thread, and which second's `utilization` overlapped the CPU profiler. Lower `analytics.aggregatePeriod` for a finer resolution.

Also changed:

- Stopping or restarting Harper loses the reports of the aggregation period in progress, at most one period (a minute by default).
- If aggregation falls behind, up to ten finished periods wait in memory; older ones are dropped, with a warning that counts the reports dropped.
- `analytics.aggregatePeriod: 0` now records nothing. Before, it still wrote every report to `hdb_raw_analytics`.
- `analytics.rawRetentionMs` is accepted and ignored.
- A node downgraded to v5.4 writes `hdb_raw_analytics` again, as before.

See [Per-thread reports](/reference/v5/analytics/overview#per-thread-reports) ([harper#5438](https://github.com/HarperFast/harper/issues/5438)).
