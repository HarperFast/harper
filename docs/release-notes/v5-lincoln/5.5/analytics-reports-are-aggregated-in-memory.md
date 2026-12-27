---
section: 'Analytics'
---

### Analytics Are Aggregated in Memory, and `hdb_raw_analytics` Is No Longer Written

Harper no longer stores each thread's per-second analytics report. The main thread adds every report to the current aggregation period in memory and writes the period's rows once, to `hdb_analytics` as before or to the new [analytics history store](/reference/v5/analytics/overview#analyticshistory), so the aggregate rows and `get_analytics`, `list_metrics` and `describe_metric` are unchanged. This removes a system-database write for every thread every second, and the read of those records back at every aggregation.

**`hdb_raw_analytics` receives no new entries.** The table stays in the `system` database: v5.5.0 removes the entries an earlier version left when the main thread receives its first analytics report after a start, if that is before it begins to shut down, so a node with analytics disabled, or in read-only mode, keeps them, as does a node that stops before any thread has reported; a removal that fails is tried again at the next start. Anything that reads the table sees no new rows, including the opt-in raw-table mode of the external [Prometheus exporter](https://github.com/HarperFast/prometheus-exporter). Read per-period values with `get_analytics`, and scrape Harper's own metrics endpoint, new in this release ([harper#5585](https://github.com/HarperFast/harper/pull/5585)), in place of that mode. Per-second values are no longer kept: one-second queue-depth peaks, per-path durations for each thread, and which second's `utilization` overlapped the CPU profiler. For a finer resolution over the last hour, with the history store on, pass `get_analytics` a `bucket_ms` shorter than the aggregation period, such as `5000` with the default settings; or lower `analytics.aggregatePeriod`.

Also changed:

- Aggregation periods are aligned to the clock: a 60-second period runs from one minute to the next, and a restart continues the period that was running. Before, a period started when its first report arrived.
- With [analytics history](/reference/v5/analytics/overview#analyticshistory) on, a clean stop stores every report received, the 5-second window still open included, and a killed process loses up to about one window and one report interval while the main thread keeps up. With history off, stopping or restarting Harper loses the reports of the aggregation period in progress, up to one period (a minute by default).
- If aggregation falls behind, finished windows wait in memory. Once more than ten periods' worth wait, or they hold more than 50,000 rows between them, the oldest is dropped, with a warning that counts the reports dropped. The window in progress and the newest finished one are never dropped.
- `analytics.aggregatePeriod: 0` now stores nothing. Before, it still wrote every report to `hdb_raw_analytics`.
- `analytics.rawRetentionMs` is accepted and ignored.
- A node downgraded to v5.4 writes `hdb_raw_analytics` again, as before.

See [Per-thread reports](/reference/v5/analytics/overview#per-thread-reports) ([harper#5438](https://github.com/HarperFast/harper/issues/5438)).
