---
section: 'Upgrade Notes'
order: 25
---

### Queries on the Analytics Tables See No New Rows After the Upgrade

From the first start of 5.5, on an upgraded node as on a new one, Harper keeps analytics in the node's own [history store](/reference/v5/analytics/overview#analyticshistory), unless `analytics.replicate` is on. A query that reads the `system` tables itself (`search_by_conditions` and the other search operations, SQL, or the external [Prometheus exporter](https://github.com/HarperFast/prometheus-exporter)) gets no error. It sees this:

- **`hdb_analytics`** keeps the rows from before the upgrade, until they expire, and gets no new ones.
- **`hdb_raw_analytics`**, which the exporter's raw-table mode reads, is emptied and no longer written, whatever the settings below say.
- **Percentiles** (`p90`, `p95` and so on) are more accurate and mostly lower for the same workload, so review alert thresholds.

`get_analytics`, `list_metrics` and `describe_metric` answer from both the table and the store, so a dashboard that uses them needs no change. For anything else, choose one before you upgrade:

- Move it to `get_analytics`.
- Set `analytics.history: false`, which keeps `hdb_analytics` written. 5.4 ignores the setting, so it can go in first.
- Set [`rollbackVersion: '5.4'`](/reference/v5/configuration/upgrades#feature-activation), which also keeps `hdb_analytics` written, until you run `activate_features`. This also keeps analytics complete if you go back to 5.4: without it, 5.4 has none for the time spent on 5.5.

See [Reading `hdb_analytics` directly](/reference/v5/analytics/overview#reading-hdb_analytics-directly) ([harper#5438](https://github.com/HarperFast/harper/issues/5438)).
