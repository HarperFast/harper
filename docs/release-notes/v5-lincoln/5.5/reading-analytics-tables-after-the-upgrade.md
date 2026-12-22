---
section: 'Upgrade Notes'
order: 25
---

### Queries on the Analytics Tables See No New Rows After the Upgrade

From the first start of 5.5, on an upgraded node as on a new one, Harper keeps analytics in the node's own [history store](/reference/v5/analytics/overview#analyticshistory) by default. (Some settings [keep it off](/reference/v5/analytics/overview#analyticshistory).) A query that reads the `system` tables itself (`search_by_conditions` and the other search operations, SQL, or the external [Prometheus exporter](https://github.com/HarperFast/prometheus-exporter)) gets no error. It sees this:

- **`hdb_analytics`** keeps the rows from before the upgrade, until they expire, and gets no new ones.
- **`hdb_raw_analytics`**, which the exporter's raw-table mode reads, [is no longer written](/reference/v5/analytics/overview#per-thread-reports), and Harper clears its old entries after the start. No setting brings it back. Read per-period values with `get_analytics` instead.
- **`analytics.aggregateRetentionMs`** still applies to the rows in `hdb_analytics`, but not to the history store, which keeps each tier for its own retention: by default every aggregation period for 48 hours, 10-minute buckets for 30 days and 1-hour buckets for a year. So a node that sets it to `0` (keep forever), or to more than a year, no longer keeps new analytics that long. To keep them longer, raise the tiers' retention in [`analytics.historyTiers`](/reference/v5/analytics/overview#analyticshistorytiers), which takes up to 100 years and has no "forever", or keep the table written as below.
- **Percentiles** (`p90`, `p95` and so on) are more accurate and mostly lower for the same workload, so review alert thresholds.

`get_analytics`, `list_metrics` and `describe_metric` answer from both the table and the store. For the time the store holds, a `get_analytics` window can return rolled-up rows, one for each bucket and not for each aggregation period, depending on how far back `start_time` is. If a dashboard adds up or counts rows, read [which tier answers and what its rows hold](/reference/v5/analytics/operations#analytics-history) first.

For anything that reads `hdb_analytics` itself, choose one before you upgrade:

- Move it to `get_analytics`.
- Set `analytics.history: false`, which keeps `hdb_analytics` written. 5.4 ignores the setting, so it can go in first.
- Set [`rollbackVersion: '5.4'`](/reference/v5/configuration/upgrades#feature-activation), which keeps `hdb_analytics` written until you run `activate_features`.

If you go back to 5.4, it has no analytics for the time history was on. The last two keep it off, for as long as they are in force.

**A node with no `analytics.replicate` key stops replicating `hdb_analytics` when it upgrades to 5.5.** Before 5.5 a configuration without [the key](/reference/v5/analytics/overview#analyticsreplicate) replicated the table, and now it does not. A new v5 install writes the key, set to `false`; the file of a node first installed on 4.5 or earlier may not have it. To keep the old behavior, set `analytics.replicate: true` on every node before you upgrade it: the node keeps replicating and writing `hdb_analytics`, and does not use the history store. `rollbackVersion` does not keep the table replicating: a node it holds, with no key, writes `hdb_analytics` for itself only.

During a rolling upgrade of a cluster whose nodes have no key:

- **An upgraded node** sends no more analytics rows to the others and takes none from them: it no longer asks for the table, and drops a row that arrives anyway. The rows it already has from other nodes stay until they expire.
- **A node still on 5.4** gets no new rows from the upgraded nodes, so its `get_analytics` shows them only up to their upgrade. The nodes on 5.4 go on replicating to each other.
- **`get_analytics` with `replicated: true`**, sent to an upgraded node, asks every node and so covers the cluster. The rows of a node it cannot reach are left out, but one that is connected and never answers holds up the response. It returns a row once from each node that has a copy, so rows from the time the table replicated come back more than once, also after the last node is upgraded. Sent to a node still on 5.4, it reads only that node's own table.
- **A node that goes back to 5.4** replicates again with the nodes that are on 5.4 or set the key to `true`. Do not count on the rows written to `hdb_analytics` in the meantime being sent afterwards: they were in our check, but replication can resume after them.

These were checked with one 5.4.6 node and one 5.5 node. The nodes on 5.4 replicating to each other, the drop of a row that arrives anyway, and replication resuming after the rows written in the meantime are read from the code and were not tested.

See [Reading `hdb_analytics` directly](/reference/v5/analytics/overview#reading-hdb_analytics-directly) ([harper#5438](https://github.com/HarperFast/harper/issues/5438)).
