---
section: 'Analytics'
---

### Analytics History in a Tiered Store

Harper now keeps analytics history in a store of the node's own, outside the system database, in three tiers: every aggregation period for 48 hours, 10-minute buckets for 30 days and 1-hour buckets for a year. `get_analytics` picks the tier from the requested range (or from `bucket_ms`), so a 30-day or one-year chart reads hundreds or thousands of records instead of every one-minute row, and `list_metrics` and `describe_metric` answer from the store's catalog instead of scanning rows. The store keeps histograms, so percentiles of rolled-up and bucketed rows are computed from merged histograms instead of averaged.

**Where it is on.** It is on by default, on a new install and from the first start after an in-place upgrade. If you set [`rollbackVersion: '5.4'`](/reference/v5/configuration/upgrades#feature-activation) before you upgrade, the node keeps the `hdb_analytics` table until you run `activate_features`, and the switch then needs no restart. The new `analytics.history` setting overrides both: `false` keeps the table, `true` turns history on whatever `rollbackVersion` says. It stays off while `hdb_analytics` replicates, which from 5.5 it does only with `analytics.replicate: true`. A node whose configuration has no such key, possible if it was first installed on 4.5 or earlier, [stops replicating the table](#queries-on-the-analytics-tables-see-no-new-rows-after-the-upgrade) and uses history like any other.

**`hdb_analytics` gets no new rows while history is on.** The rows already in it answer the time before the store existed, until they expire. Anything that reads the table directly (`search_by_conditions`, SQL, the external [Prometheus exporter](https://github.com/HarperFast/prometheus-exporter)) sees no new rows. The upgrade notes say [what to do first](#queries-on-the-analytics-tables-see-no-new-rows-after-the-upgrade): move it to `get_analytics` or set `analytics.history: false`, which keeps the table written; Harper's own metrics endpoint (`/metrics`), new in 5.5, can replace the exporter after the upgrade: keep the table written until the scrape has moved.

**Going back to 5.4** loses no data in the store, but 5.4 has no analytics for the time history was on. It ignores the store and writes the table again, so its charts show a gap for that time. Set `rollbackVersion: '5.4'` before you upgrade, and go back before you run `activate_features`, to avoid the gap. (Other changes in 5.5 have their own [steps before a rollback](/reference/v5/configuration/upgrades#rolling-back-one-minor).) Setting it, or `analytics.history: false`, once history has been on leaves the same gap until history is back on. The store is not part of a database backup.

See [Analytics history](/reference/v5/analytics/operations#analytics-history) and [`analytics.history`](/reference/v5/analytics/overview#analyticshistory) ([harper#5438](https://github.com/HarperFast/harper/issues/5438)).
