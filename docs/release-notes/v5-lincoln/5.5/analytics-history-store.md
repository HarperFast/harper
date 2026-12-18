---
section: 'Analytics'
---

### Analytics History in a Tiered Store

The new `analytics.history` setting (off by default) keeps analytics history in a store of the node's own, outside the system database, in three tiers: every aggregation period for 48 hours, 10-minute buckets for 30 days and 1-hour buckets for a year. With it on, `get_analytics` picks the tier from the requested range (or from `bucket_ms`), so a 30-day or one-year chart reads hundreds or thousands of records instead of every one-minute row, and `list_metrics` and `describe_metric` answer from the store's catalog instead of scanning rows. The store keeps histograms, so percentiles of rolled-up and bucketed rows are computed from merged histograms instead of averaged. `hdb_analytics` is still written and still answers the time before the store existed. See [Analytics history](/reference/v5/analytics/operations#analytics-history) and [`analytics.history`](/reference/v5/analytics/overview#analyticshistory) ([harper#5438](https://github.com/HarperFast/harper/issues/5438)).
