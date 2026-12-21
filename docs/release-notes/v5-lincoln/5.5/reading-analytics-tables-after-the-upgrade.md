---
section: 'Upgrade Notes'
order: 25
---

### Queries on the Analytics Tables See No New Rows After the Upgrade

From the first start of 5.5, on an upgraded node as on a new one, Harper keeps analytics in the node's own [history store](/reference/v5/analytics/overview#analyticshistory) by default. (Some settings [keep it off](/reference/v5/analytics/overview#analyticshistory), such as `analytics.replicate`.) A query that reads the `system` tables itself (`search_by_conditions` and the other search operations, SQL, or the external [Prometheus exporter](https://github.com/HarperFast/prometheus-exporter)) gets no error. It sees this:

- **`hdb_analytics`** keeps the rows from before the upgrade, until they expire, and gets no new ones.
- **`hdb_raw_analytics`**, which the exporter's raw-table mode reads, [is no longer written](/reference/v5/analytics/overview#per-thread-reports), and its old entries are removed. No setting brings it back. Read per-period values with `get_analytics` instead.
- **Percentiles** (`p90`, `p95` and so on) are more accurate and mostly lower for the same workload, so review alert thresholds.

`get_analytics`, `list_metrics` and `describe_metric` answer from both the table and the store. A `get_analytics` window that reaches back more than 48 hours now returns [rolled-up rows](/reference/v5/analytics/operations#analytics-history), whose `count` and other counters are means per aggregation period: multiply by `bucketRows` before you add them up.

For anything that reads `hdb_analytics` itself, choose one before you upgrade:

- Move it to `get_analytics`.
- Set `analytics.history: false`, which keeps `hdb_analytics` written. 5.4 ignores the setting, so it can go in first.
- Set [`rollbackVersion: '5.4'`](/reference/v5/configuration/upgrades#feature-activation), which keeps `hdb_analytics` written until you run `activate_features`.

The last two also keep analytics complete if you go back to 5.4. Without either, 5.4 has none for the time history was on.

See [Reading `hdb_analytics` directly](/reference/v5/analytics/overview#reading-hdb_analytics-directly) ([harper#5438](https://github.com/HarperFast/harper/issues/5438)).
