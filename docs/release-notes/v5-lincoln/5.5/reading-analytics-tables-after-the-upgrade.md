---
section: 'Upgrade Notes'
order: 25
---

### Queries on the Analytics Tables See No New Rows After the Upgrade

From the first start of 5.5, on an upgraded node as on a new one, Harper keeps analytics in the node's own [history store](/reference/v5/analytics/overview#analyticshistory) by default. (Some settings [keep it off](/reference/v5/analytics/overview#analyticshistory). In particular, a node whose configuration does not set `analytics.replicate: false` replicates `hdb_analytics` and keeps writing it as before: check for the key if the node was first installed on 4.5 or earlier.) A query that reads the `system` tables itself (`search_by_conditions` and the other search operations, SQL, or the external [Prometheus exporter](https://github.com/HarperFast/prometheus-exporter)) gets no error. It sees this:

- **`hdb_analytics`** keeps the rows from before the upgrade, until they expire, and gets no new ones.
- **`hdb_raw_analytics`**, which the exporter's raw-table mode reads, [is no longer written](/reference/v5/analytics/overview#per-thread-reports), and Harper clears its old entries after the start. No setting brings it back. Read per-period values with `get_analytics` instead.
- **Percentiles** (`p90`, `p95` and so on) are more accurate and mostly lower for the same workload, so review alert thresholds.

`get_analytics`, `list_metrics` and `describe_metric` answer from both the table and the store. For the time the store holds, a `get_analytics` window can return rolled-up rows, one for each bucket and not for each aggregation period, depending on how far back `start_time` is. If a dashboard adds up or counts rows, read [which tier answers and what its rows hold](/reference/v5/analytics/operations#analytics-history) first.

For anything that reads `hdb_analytics` itself, choose one before you upgrade:

- Move it to `get_analytics`.
- Set `analytics.history: false`, which keeps `hdb_analytics` written. 5.4 ignores the setting, so it can go in first.
- Set [`rollbackVersion: '5.4'`](/reference/v5/configuration/upgrades#feature-activation), which keeps `hdb_analytics` written until you run `activate_features`.

If you go back to 5.4, it has no analytics for the time history was on. The last two keep it off, for as long as they are in force.

See [Reading `hdb_analytics` directly](/reference/v5/analytics/overview#reading-hdb_analytics-directly) ([harper#5438](https://github.com/HarperFast/harper/issues/5438)).
