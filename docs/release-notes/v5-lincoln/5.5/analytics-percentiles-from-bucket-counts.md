---
section: 'Analytics'
---

### Analytics Percentiles Are Computed From Bucket Counts

The percentile fields of `hdb_analytics` rows and `get_analytics` results (`p1` through `p999`) are now within 2.17% of the true sample percentile. Each thread counts a series' samples into fixed buckets, 16 for each doubling, and the main thread adds the counts of all threads before reading the percentiles, so a percentile is the same whether one thread or many recorded the samples. Previously each thread reported at most ten points a second and the aggregate interpolated between them, which read 10% to 40% high on skewed series, and more at the tail of a heavy-tailed one.

**Percentile values shift, mostly down, for the same workload.** Review alert thresholds and dashboards that compare percentiles across the upgrade. `mean`, `count` and the row's field names are unchanged.

The per-second entries in `hdb_raw_analytics` change shape: a sampled entry is now listed under `sampled` instead of `metrics`, and carries `histogram` (bucket counts with the exact `total`, `min` and `max`) in place of `distribution`. Anything that reads raw entries directly needs to read the new shape. See [Raw Analytics](/reference/v5/analytics/overview#raw-analytics-hdb_raw_analytics) and [percentile accuracy](/reference/v5/analytics/overview#percentile-accuracy) ([harper#5438](https://github.com/HarperFast/harper/issues/5438)).
