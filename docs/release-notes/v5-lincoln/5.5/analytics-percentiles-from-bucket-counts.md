---
section: 'Analytics'
---

### Analytics Percentiles Are Computed From Bucket Counts

The percentile fields of an `hdb_analytics` row (`p1` through `p999`) are now within 2.17% of the true sample percentile of its aggregation period, for magnitudes from 2<sup>-64</sup> to 2<sup>64</sup>. Each thread counts a series' samples into fixed buckets, 16 for each doubling, and the main thread adds the counts of all threads before reading the percentiles, so a percentile is the same whether one thread or many recorded the samples. Previously each thread reported at most ten points a second and the aggregate interpolated between them, which read 10% to 40% high on skewed series, and more at the tail of a heavy-tailed one.

**Percentile values shift, mostly down, for the same workload.** Review alert thresholds and dashboards that compare percentiles across the upgrade. `mean`, `count` and the row's field names are unchanged. A `get_analytics` row that covers several periods still averages their percentiles when any of them is read from the table; with [`analytics.history`](/reference/v5/analytics/overview#analyticshistory) on, a row whose periods are all in the history store is read from their merged bucket counts.

The per-second entries in `hdb_raw_analytics` change shape: a sampled entry now carries `histogram` (bucket counts with the exact `total`, `min` and `max`) in place of `distribution`. Anything that reads raw entries directly needs to read the new shape. See [Raw Analytics](/reference/v5/analytics/overview#raw-analytics-hdb_raw_analytics) and [percentile accuracy](/reference/v5/analytics/overview#percentile-accuracy) ([harper#5438](https://github.com/HarperFast/harper/issues/5438)).
