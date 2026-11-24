---
section: 'Analytics'
---

### `get_analytics` Buckets Rows With `bucket_ms`

`get_analytics` now honors `bucket_ms`. Previously the parameter was accepted and ignored, so a 7-day or 30-day window returned every stored row and could time out. With `bucket_ms`, each node and series gets at most one row per epoch-aligned bucket. Each row is the mean of the stored rows it replaces, and `bucketRows` holds the number of rows folded into it. `bucket_ms` requires `start_time`, and a value that is not a positive integer is now rejected. See [Bucketing](/reference/v5/analytics/operations#bucketing) ([harper#1997](https://github.com/HarperFast/harper/issues/1997)).
