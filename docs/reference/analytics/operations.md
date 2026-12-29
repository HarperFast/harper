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

Analytics data can also be queried directly via `search_by_conditions` on the `hdb_analytics` table in the `system` database — see [Analytics Overview](./overview) for details on the table structure. With [`analytics.history`](./overview.md#analyticshistory) on, which is the default from v5.5.0 unless [`rollbackVersion`](../configuration/upgrades.md#feature-activation) holds it off, that table gets no new rows, and these operations are the way to read analytics. The `hdb_raw_analytics` table is no longer written from v5.5.0 (see [Per-thread reports](./overview#per-thread-reports)).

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

Returns the structure and available attributes for a specific metric. <VersionBadge type="changed" version="v5.5.0" /> For a [declared metric](./overview.md#declaring-a-metric), including built-in metrics with named labels or units, it also returns the `declaration`, even before any value is recorded. A built-in metric's `declaration` adds `measures`, the unit of each named measure, such as `bytes` for `memory`'s `heapUsed`.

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
	],
	"declaration": {
		"measures": { "userCPUTime": "milliseconds", "systemCPUTime": "milliseconds" }
	}
}
```

A [declared metric](./overview.md#declaring-a-metric) adds its declaration. Before any row of it is stored, the declaration is all there is:

```json
{
	"declaration": {
		"labels": { "path": "route", "method": "region" },
		"unit": "milliseconds",
		"description": "Time to place an order."
	}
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

On the table, bucketing reduces what is returned, not what is read: the query still scans every stored row in the window. With [analytics history](#analytics-history) in use, the store's coarser tiers answer instead. Measured in-process over 288,000 stored rows (30 days at 90-second periods, 2 nodes and 5 databases), a 4-hour `bucket_ms` returned 1,800 rows (221 KB of JSON instead of 29.9 MB), and the query time fell from 6.0 to 4.4 seconds.

```json
{
	"operation": "get_analytics",
	"metric": "database-size",
	"start_time": 1769198332754,
	"end_time": 1771790332754,
	"bucket_ms": 14400000
}
```

### Analytics history

<VersionBadge version="v5.5.0" />

With [`analytics.history`](./overview.md#analyticshistory) on (the default, unless [`rollbackVersion`](../configuration/upgrades.md#feature-activation) holds it off), `get_analytics`, `list_metrics` and `describe_metric` read the node's analytics history store, which keeps one wide record per aggregation period in three tiers (by default, every aggregation period for 48 hours, 10-minute buckets for 30 days and 1-hour buckets for a year). Below them, a finest tier keeps 5-second windows for an hour (by default; see [`analytics.historyFinestPeriod`](./overview.md#analyticshistoryfinestperiod); a period 5 seconds does not divide, such as 7 seconds, has no such tier). While it is on `hdb_analytics` gets no new rows; the rows it already holds answer the part of a window before the store's first record.

- **Which tier.** Without `bucket_ms`, the read uses the first of tiers 1 to 3 whose retention reaches `start_time` (a window of the last hour or the last 24 hours reads tier 1, a 7-day window tier 2, a 90-day window tier 3), or the coarsest tier without `start_time`; it never reads the finest tier, so recent time has a row per aggregation period, as `hdb_analytics` does. **For 5-second detail over the last hour, pass a `bucket_ms` shorter than the aggregation period, such as `5000`:** only then is the finest tier read, for every aggregation period it still holds whole, and tier 1 for the time before that. With `bucket_ms`, it uses the coarsest tier whose bucket length divides `bucket_ms` and whose retention reaches `start_time`. When none does (15 minutes over last week, on the default tiers), it uses the coarsest tier whose bucket length is at most `bucket_ms` and whose retention reaches `start_time`, each of its buckets in the `bucket_ms` bucket its start falls in, so those buckets hold unequal numbers of aggregation periods (`bucketRows` says how many); a `bucket_ms` shorter than tier 2's bucket length reaches back only as far as tier 1's retention. Where the chosen tier's buckets do not fit the window (a bucket that starts before `start_time` or ends after `end_time`, a bucket it lacks, and the newest part, not rolled up yet), the finer tiers answer, down to tier 1, or the finest tier for a `bucket_ms` shorter than the period; when they no longer hold the part of a bucket inside the window, a bucket that ends after `end_time` is returned whole. Where neither the chosen tier nor a finer one holds the older part of the window yet, because the tier's retention was raised or a new `aggregatePeriod` or `period` started it empty, the next coarser tier that holds it answers, up to the first of its bucket edges from which the finer tiers hold everything; with `bucket_ms`, that is tier 1 or a tier whose bucket length is at most `bucket_ms`. A read with a condition on a measure starts from the first of those tiers instead, whatever the window's length (see Conditions).
- **Rows.** A tier-1 row is the row `hdb_analytics` would hold for that aggregation period, except that its percentiles can differ within the error below and a `max…` measure is the largest of its windows' values; the period still running is in no such row until it ends. A tier-2 or tier-3 row covers its whole bucket and is the mean row of the aggregation periods it holds, exactly as a [bucketed](#bucketing) row is: `count`, `period` and the other measures are means per aggregation period, with the exceptions [Bucketing](#bucketing) lists (`ratio` is recomputed, `max…` measures take the largest, and a `cumulative` series keeps its newest values), `bucketRows` is the number of aggregation periods in the row, and `id` is the bucket's start. A `bucket_ms` of an aggregation period or more folds whole periods, each in the bucket its `id` falls in, so one that `end_time` cuts is returned whole. A shorter one folds finest-tier windows as stored rows: a window's `count` and other measures are the window's own, and its `period` is the window's length in milliseconds. Where a bucket holds both a window and a period (the edge of the finest tier's reach), its `count` is a mean per stored row; `count / period` (a rate) and `count × bucketRows` (a total) hold whichever it folds. Its percentiles are computed from the merged histograms of those periods, so a bucket's or a rolled-up row's `p95` is a percentile of the merged distributions, not a mean of percentiles. The histograms count every sample the periods recorded, in 16 buckets for each doubling, so a merged percentile is within 2.17% of the sample at that rank (for magnitudes from 2⁻⁶⁴ to 2⁶⁴; ones outside are counted in the edge buckets). A row merged from several histograms does not keep its smallest and largest sample, so a series of equal values reads its bucket's value there (5.07 for a constant 5). That is a rolled-up or bucketed row, and a tier-1 row of a series that reported in more than one finest-tier window; a tier-1 row from a single window, and an `hdb_analytics` row, read the value itself. Where a bucket includes table rows from before the store, or a period stored without its histogram, its percentiles are folded from the periods' stored percentiles instead. With `bucket_ms`, buckets are folded from those histograms too.
- **Before the store, and gaps.** The time before the store's first record (before history was turned on) is read from `hdb_analytics` as before; from that record on, the store alone answers. A store row is in a window, and in a bucket, by its `id`, which every row of its record shares: a finest-tier row's `id` is its window's start, a tier-1 row's its aggregation period's start, and a tier-2 or tier-3 row's its bucket's start. The store's first record after `hdb_analytics` was written instead takes an `id` just after the table's newest row, so a read never counts that time twice. Three things leave a gap after it. A window whose write to the store failed, or that ended while the store could not be written or a store with history could not be opened (all logged), is not written to the table instead. A metric the store cannot encode is left out of that window (logged). A period recorded while history was off (turned off, held off by `rollbackVersion`, or on 5.4) is in the table and is read from there while history stays off, but not once it is on again.
- **Many series.** When a metric has more than 1,000 series in one record, the store keeps the busiest 999 and adds the rest into one `path: '(other)'` series: its counts are their sums, its means and percentiles cover all their observations. For full-text telemetry, ages, `sampledAt`, histogram bounds and `droppedRows` in `(other)` are the largest among those series, not sums. Series are numbered for the store's life, and numbers are not reused: past 10,000 series of one metric, or 100,000 of all metrics together, a new series is counted in its metric's `(other)` series from then on. Past 4,096 metrics, a new metric is not stored at all, and `list_metrics` does not list it. Each limit is logged once when reached.
- **Conditions.** A condition on a measure is checked on each row the store reads: at tier 1 that is an aggregation period's row, as in the table; at tiers 2 and 3 it is the bucket's mean row, which carries `bucketRows`; with a `bucket_ms` shorter than the aggregation period, where the finest tier holds the time, it is a window's row. With `bucket_ms`, as on the table, the condition selects the rows each bucket folds, so a returned bucket's mean can fail it. A read with such a condition takes each part of the window from the first tier it may use that still holds it, so without `bucket_ms`, wherever tier 1 holds the time, the rows checked are the ones the table would check, however wide the window. Older time is checked on mean rows, and so is the one coarser bucket where tier 1's oldest kept period falls, since tier 1 may no longer hold all of it. A condition on `node` applies to the part of the window `hdb_analytics` answers too, when the window reaches the store's first entry; a window wholly before it is read as on a node without history, where `node` matches no stored row.
- **`coalesce_time`** applies once to the whole unbucketed result, the part from `hdb_analytics` and the part from the store together.
- **When the store cannot be read.** A store that holds history, or may hold it, and cannot be opened (the next aggregation tries again, and so does a read a minute or more later), a node shutting down, or a thread that cannot reach the main thread answers all three operations with a 503 to retry, not with `hdb_analytics`, which does not hold what the store holds. A store that cannot be opened, and in which Harper [finds no stored history](./overview.md#analyticshistory), leaves these operations, and new rows, on `hdb_analytics` for as long as that Harper process runs; each later start with history on tries the store again.
- **Read-only mode, and `analytics.aggregatePeriod: 0`.** Such a node writes no history, but these operations still read a store that holds some. It rolls nothing up either, so the period its last stop cut stays in the finest tier. Where no store has held any, they read `hdb_analytics`.
- **`list_metrics` and `describe_metric`** answer from the store's catalog. For the part of `custom_metrics_window` before the store's first record, `list_metrics` also scans `hdb_analytics`, and `describe_metric` describes a metric the store has never held from the table.
- **Threads.** The store is read on the main thread, so a call that reaches a worker thread (from a component's `server.operation()`, an MCP tool or a cluster peer) is answered by the main thread, and the rows of `get_analytics` stream back in chunks.

### Read behavior

`get_analytics` queries read against the latest committed data without holding a consistent read
snapshot open for the duration of the query. This minimizes the impact of long-running analytics
scans on the rest of the system — a query never pins a snapshot that would otherwise block storage
compaction for its duration. The trade-off is that results are not guaranteed to reflect a single point in
time: rows written while the query is iterating may be included.

## Related

- [Analytics Overview](./overview)
- [Operations API Overview](../operations-api/overview.md)
