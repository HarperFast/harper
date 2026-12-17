---
id: operations
title: Analytics Operations
sidebar_position: 20
sidebar_label: 'Operations'
---

<!-- Source: versioned_docs/version-4.7/developers/operations-api/analytics.md (primary) -->
<!-- Source: versioned_docs/version-4.7/reference/analytics.md (metric names and descriptions) -->
<!-- Source: release-notes/v4-tucker/4.7.0.md (confirmed new analytics/licensing functionality) -->

Operations for querying Harper analytics data. All operations require `superuser` permission.

Analytics data can also be queried directly via `search_by_conditions` on the `hdb_raw_analytics` and `hdb_analytics` tables in the `system` database — see [Analytics Overview](./overview) for details on the table structure.

---

## `list_metrics`

Returns the list of available metric names that can be queried with `get_analytics`.

### Parameters

| Parameter      | Required | Type     | Description                                                              |
| -------------- | -------- | -------- | ------------------------------------------------------------------------ |
| `operation`    | Yes      | string   | Must be `"list_metrics"`                                                 |
| `metric_types` | No       | string[] | Filter by type: `"builtin"`, `"custom"`, or both. Default: `["builtin"]` |

### Request

```json
{
	"operation": "list_metrics",
	"metric_types": ["custom", "builtin"]
}
```

### Response

```json
["resource-usage", "table-size", "database-size", "main-thread-utilization", "utilization", "storage-volume"]
```

---

## `describe_metric`

Returns the structure and available attributes for a specific metric.

### Parameters

| Parameter   | Required | Type   | Description                    |
| ----------- | -------- | ------ | ------------------------------ |
| `operation` | Yes      | string | Must be `"describe_metric"`    |
| `metric`    | Yes      | string | Name of the metric to describe |

### Request

```json
{
	"operation": "describe_metric",
	"metric": "resource-usage"
}
```

### Response

```json
{
	"attributes": [
		{ "name": "id", "type": "number" },
		{ "name": "metric", "type": "string" },
		{ "name": "userCPUTime", "type": "number" },
		{ "name": "systemCPUTime", "type": "number" },
		{ "name": "node", "type": "string" }
	]
}
```

---

## `get_analytics`

Queries analytics data for a specific metric over a time range.

### Parameters

| Parameter        | Required | Type     | Description                                                                                                                      |
| ---------------- | -------- | -------- | -------------------------------------------------------------------------------------------------------------------------------- |
| `operation`      | Yes      | string   | Must be `"get_analytics"`                                                                                                        |
| `metric`         | Yes      | string   | Metric name — use `list_metrics` to get valid values                                                                             |
| `start_time`     | No       | number   | Start of time range as Unix timestamp in milliseconds                                                                            |
| `end_time`       | No       | number   | End of time range as Unix timestamp in milliseconds                                                                              |
| `get_attributes` | No       | string[] | Attributes to include in each result. If omitted, all attributes are returned                                                    |
| `conditions`     | No       | object[] | Additional filter conditions. Same format as [`search_by_conditions`](../operations-api/operations.md#nosql-operations)          |
| `bucket_ms`      | No       | integer  | Return one row per bucket of this many milliseconds for each node and series. Requires `start_time`. See [Bucketing](#bucketing) |

### Request

```json
{
	"operation": "get_analytics",
	"metric": "resource-usage",
	"start_time": 1769198332754,
	"end_time": 1769198532754,
	"get_attributes": ["id", "metric", "userCPUTime", "systemCPUTime"],
	"conditions": [
		{
			"attribute": "node",
			"operator": "equals",
			"value": "node1.example.com"
		}
	]
}
```

### Response

```json
[
	{
		"id": "12345",
		"metric": "resource-usage",
		"userCPUTime": 100,
		"systemCPUTime": 50
	},
	{
		"id": "67890",
		"metric": "resource-usage",
		"userCPUTime": 150,
		"systemCPUTime": 75
	}
]
```

### Bucketing

<VersionBadge version="v5.5.0" />

Without `bucket_ms`, `get_analytics` returns every stored row in the window, one per aggregation period for each node and series. A wide window can return hundreds of thousands of rows. With `bucket_ms`, rows are folded into buckets aligned to the Unix epoch (`id` is a multiple of `bucket_ms`), and each node and series gets at most one row per bucket. A series is a distinct combination of `metric`, `path`, `method`, `type`, `thread`, `database`, `table`, `log` and `series`.

A bucketed row is the mean of the stored rows it replaces:

- Every numeric attribute is averaged over the rows that carry it, including `count`, `total` and `period`. A per-period counter that every folded row carries alongside `period` therefore keeps its rate against `period`; one missing from some rows is averaged over fewer rows than `period` is.
- `bucketRows` is the number of stored rows folded into the row, and replaces a stored attribute of that name, so a bucket's total of a per-period counter that every folded row carries, such as `count`, is that counter times `bucketRows`.
- `mean`, `median` and the percentiles (`p90` and so on) are weighted by each row's `count`. A percentile of a bucket is an approximation: it is the count-weighted mean of the stored rows' percentiles.
- `ratio` is the bucket's total over its count, and attributes named `max…` (such as `maxDepth`) take the largest value.
- `time` and non-numeric attributes come from the newest row. A series whose rows are marked `cumulative` (full-text telemetry) keeps its newest row unchanged.

`bucket_ms` requires `start_time`. Without `end_time` the window runs to the newest row, and the scan reads every stored row from `start_time` on, of every metric, to keep the buckets in time order; an `end_time` bounds that time range, though the scan still reads every metric's rows inside it. The first bucket can start before `start_time`, because buckets are aligned to the epoch, not to the window. `coalesce_time` has no effect when `bucket_ms` is set. With `replicated: true`, the node that receives the request buckets each peer's rows too, including those from a peer that does not support `bucket_ms`. If the receiving node does not support `bucket_ms`, only the rows from peers that do come back bucketed.

Bucketing reduces what is returned, not what is read: the query still scans every stored row in the window. Measured in-process over 288,000 stored rows (30 days at 90-second periods, 2 nodes and 5 databases), a 4-hour `bucket_ms` returned 1,800 rows (221 KB of JSON instead of 29.9 MB), and the query time fell from 6.0 to 4.4 seconds.

```json
{
	"operation": "get_analytics",
	"metric": "database-size",
	"start_time": 1769198332754,
	"end_time": 1771790332754,
	"bucket_ms": 14400000
}
```

### Read behavior

`get_analytics` queries read against the latest committed data without holding a consistent read
snapshot open for the duration of the query. This minimizes the impact of long-running analytics
scans on the rest of the system — a query never pins a snapshot that would otherwise block storage
compaction for its duration. The trade-off is that results are not guaranteed to reflect a single point in
time: rows written while the query is iterating may be included.

## Related

- [Analytics Overview](./overview)
- [Operations API Overview](../operations-api/overview.md)
