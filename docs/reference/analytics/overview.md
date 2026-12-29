---
id: overview
title: Analytics
sidebar_position: 10
sidebar_label: 'Overview'
---

<!-- Source: versioned_docs/version-4.7/reference/analytics.md (primary) -->
<!-- Source: release-notes/v4-tucker/4.5.0.md (confirmed resource and storage analytics added) -->
<!-- Source: release-notes/v4-tucker/4.7.0.md (confirmed new analytics/licensing functionality) -->

<VersionBadge version="v4.5.0" /> (resource and storage analytics)

Harper collects real-time telemetry and statistics across all operations, URL endpoints, and messaging topics. This data can be used to monitor server health, understand traffic and usage patterns, identify resource-intensive queries, and inform scaling decisions.

## Scraping metrics

<VersionBadge version="v5.5.0" />

Send `GET /metrics` to the operations server with the same credentials and permissions you use for `get_analytics`.
The GET checks the authenticated user directly. The POST body's `impersonate` field does not apply.
Choose a format with the HTTP `Accept` header.

| Accept                                        | Response                                             |
| --------------------------------------------- | ---------------------------------------------------- |
| `application/openmetrics-text; version=1.0.0` | OpenMetrics, ending in `# EOF`. This is the default. |
| `text/plain; version=0.0.4`                   | Prometheus text                                      |

The first scrape starts the running totals, whether it is authorized on the operations server or arrives on the [metrics listener](#scraping-without-credentials). A `HEAD /metrics` on the operations server counts as a scrape; one on the metrics listener does not. Harper includes each report received after that point, apart from samples it skips as invalid or past the series limits in [Names and labels](#names-and-labels).
The first reporting window can include earlier activity, especially for process and database counters. Use the first reading as a baseline.
Every collector sees the same totals. Scrapes never clear them. A worker restart keeps them, and a process restart clears them.
Use `rate()` or `increase()` for changes between scrapes. `harper_process_start_time_seconds` gives the process start time in Unix seconds.
`harper_build_info` has value 1 and labels `schema_version="1"` and `harper_version`.

The endpoint uses incoming reports and the main thread's existing measurements. It needs no history setting and reads no tables.
Activity usually appears after the next one-second report. Database and process measurements follow the aggregation schedule.
With analytics disabled or the node in read-only mode from startup, only start time, build information and the dropped measurement counter are available.

### Scraping without credentials

<VersionBadge version="v5.5.0" />

A collector that cannot hold Harper credentials can scrape a separate listener instead. Set `analytics.metricsPort`, and Harper's main thread opens a plain HTTP listener (no TLS) on that port at `analytics.metricsHost`. Leave `metricsPort` unset and no listener is opened.

The default host is `127.0.0.1`, the IPv4 loopback address only. A collector on the same machine must connect to `127.0.0.1`; `localhost` can resolve to `::1`, where nothing listens.

```yaml
analytics:
  metricsPort: 9929
  metricsHost: 10.0.0.5 # an address only your collector can reach
```

- It serves `GET /metrics` with the same formats, `Accept` handling, totals and headers as the operations server. The only compression it offers is gzip, when the collector accepts it.
- `HEAD /metrics` returns the headers only. It does not run a scrape, so it does not start the totals.
- Harper checks the path first, then the method, then the body. Any other path gets an empty 404, `/metrics` with another method an empty 405, and a `GET` with a body an empty 413. It closes the connection after refusing a body instead of reading it.
- It renders at most two scrapes at a time; a third gets `503` with `Retry-After: 1`. A connection also gets that `503` for a `GET` it pipelines before its previous scrape has been sent. It closes connections that are slow to send their headers, and ends any response still running after 60 seconds, so a collector that stops reading, or reads slowly, can hold a scrape for up to 60 seconds.
- Harper reads both settings at startup, so restart after changing them. Harper opens the listener after its own ports, so a `metricsPort` that is already in use, by Harper or anything else, is the one refused: Harper logs an error and runs without the listener.

The listener checks no `Authorization` header, cookie or client certificate, and attaches no Harper user. It is not affected by [`authentication.authorizeLocal`](../security/configuration.md#authorizelocal) and does not need the `get_analytics` permission. Which port a request arrives on is the only access control.

:::warning
Anyone who can connect to this port can read every metric, including labels that name your databases, tables, resources and operations, and the descriptions of [declared metrics](#declaring-a-metric). Bind it to an address only your collector can reach, such as the container's own address on a private network. Do not publish the port, forward it through a reverse proxy, or bind it to a public interface.
:::

### Names and labels

Harper prefixes analytics names with `harper_` and replaces each character outside `[a-zA-Z0-9_]` with `_`.
A named measure adds its name after an underscore, and a known [unit](#units) follows it.

- Counts become counters ending in `_total`. For a Boolean metric, `harper_success_total` counts reports of success or failure and `harper_success_sum_total` counts the true results. The `connections` total is the number of open WebSockets when it was recorded, so it has no sum counter; read the gauge `harper_ws_connections_connections`.
- Numeric gauges show the latest reading. For `byThread` gauges such as `harper_memory_heapUsed_bytes`, Harper sums the latest reports from live threads. Process RSS is a single reading. For `perThread` gauges and worker utilization, Harper takes the largest reported peak (fields like `maxDelay`) and averages other values across reporting threads.
- Full-text gauges keep their last reading between samples. When a worker closes its last handle for a named index, Harper removes that worker from the reading. The gauge becomes zero if no workers remain. Database, table and log gauges disappear when the next completed storage collection omits them. This can happen after a failed read. Their counters stay available.
- Period deltas for resource usage and RocksDB counters accumulate. Use `get_analytics` for nonnumeric fields, including the full-text collector's exact decimal strings.
- If names collide after sanitizing or adding suffixes, the first family keeps the name. Harper reserves the fixed names and keeps up to 4,096 analytics families. If a report needs more families than remain, Harper refuses its new points together. Each measurement rejected at that limit increments `harper_metrics_dropped_total`. Name collisions and changes of metric kind do not count as capacity losses; Harper logs a warning once for each family a name collision leaves out. If a custom name conflicts with the generated sum, the count can appear without the sum. `harper_response` is reserved for [HTTP responses](#http-responses), and a built-in family's name with its [unit](#units), such as `harper_duration_seconds`, is reserved for that metric, as are the plain names of built-in metrics without a unit, such as `harper_db_write` or `harper_cache_hit`. A row reported under a built-in metric's name in a shape Harper does not record, such as a count under `duration` or a number under `cache-hit`, is left out with a warning.

Analytics labels are the `path`, `method` and `type` a metric was recorded with, when present. A [declaration](#declaring-a-metric) can give these slots other names. Add host and cluster labels in the scraper.
Built-in metrics name a slot where it always holds the same kind of value:

| Metric                                                                                   | Labels                                   |
| ---------------------------------------------------------------------------------------- | ---------------------------------------- |
| `tls-handshake`, `tls-reused`, `service-unavailable`                                     | `port`                                   |
| `cache-hit`, `db-read`, `db-write`, `db-message`                                         | `table`                                  |
| `cache-resolution`                                                                       | `table`, and `outcome` for `type`        |
| `model-calibrate`                                                                        | `outcome` for `method`                   |
| `connection`                                                                             | `protocol`, `event`                      |
| `subscription-overflow`                                                                  | `transport`                              |
| `mqtt-refused`                                                                           | `reason`, `action`                       |
| `mqtt-disconnect`                                                                        | `cause`                                  |
| `fulltext`                                                                               | `index`, `role`                          |
| `table-size`, `database-size`, `storage-volume`, `rocksdb-stats`, `rocksdb-txnlog-stats` | `database`, `table` and `log` as present |

Harper admits up to 1,000 label combinations per metric and 4,096 series across the process. Each named measure counts separately toward the process limit. A histogram counts once, including all its buckets.
Admitted series keep their labels for the life of the process. Additional series share one extra `(other)` series per family, in the first label: `path="(other)"`, or the name a declaration gives that slot, such as `database="(other)"`.
Harper admits the measures of a new row together. If only one slot remains, a new Boolean metric's count and sum both go to overflow. That metric keeps sending new labels to overflow, even if a later report has fewer measures. Existing series keep their labels. If new fields on an existing series cannot all fit, Harper refuses the group and increments `harper_metrics_dropped_total` once per refused field. Traffic can fill the budget before the first storage collection, so check for `(other)` before relying on individual database gauges.
Unregistered operations without an admitted label, unrecognized HTTP methods and sets of labels longer than 256 bytes after escaping also go there.
An overflow gauge shows the highest reading among grouped identities in the latest collection or across the latest live thread reports.

Full-text indexes can report at different times. For full-text overflow, Harper uses the latest peak each worker reported for live indexes. A smaller sample can hide a higher reading from another index. Closing one index cannot tell Harper whether all the others closed, so the last peak can remain after they all close. A new live sample replaces it. Disabling full-text telemetry or stopping the worker clears it.

Each report is added to the totals as it arrives, so a scrape reflects every report received before it, apart from the samples skipped as described here.
An addition that would make a running sum infinite increments `harper_metrics_dropped_total` and leaves the previous value in place. Stored analytics are unaffected.

### Units

Metrics use base units, as Prometheus expects. A family whose unit Harper knows ends in that unit: `_seconds` for times, `_bytes` for sizes and `_ratio` for fractions from 0 to 1. `cpuUtilization`, which exceeds 1 when several cores are busy, has no unit. A counter keeps `_total` after the unit, as in `harper_resource_usage_userCPUTime_seconds_total`. OpenMetrics output adds a `# UNIT` line to each such family; Prometheus text has none.

Harper converts when it writes the response. A value recorded in milliseconds or microseconds is written in seconds, in histogram buckets, `_sum` and gauges alike. Counts are never converted. A family with no known unit keeps its recorded values and has no unit suffix. `get_analytics` and the analytics tables keep the recorded units.

| Metric                                                                                                                                             | Measures                                                       | Unit                             |
| -------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------- | -------------------------------- |
| `duration`, `request-time`, `transfer`, `transaction-commit-time`, `mqtt-delivery-latency`, `tls-handshake`, `cache-resolution`, `model-calibrate` | observations                                                   | milliseconds, written as seconds |
| `bytes-sent`, `bytes-received`                                                                                                                     | observations                                                   | bytes                            |
| `memory`, `main-thread-utilization`                                                                                                                | `rss`, `heapTotal`, `heapUsed`, `external`, `arrayBuffers`     | bytes                            |
| `main-thread-utilization`, `utilization`                                                                                                           | `idle`, `active`, `taskQueueLatency`                           | milliseconds, written as seconds |
| `utilization`                                                                                                                                      | `utilization`                                                  | ratio                            |
| `resource-usage`                                                                                                                                   | `userCPUTime`, `systemCPUTime`                                 | milliseconds, written as seconds |
| `event-loop-delay`                                                                                                                                 | `mean`, `maxDelay`                                             | milliseconds, written as seconds |
| `node-storage`, `table-size`, `database-size`, `storage-volume`                                                                                    | `size`, `used`, `free`, `audit`, `transactionLog`, `available` | bytes                            |
| `rocksdb-stats`                                                                                                                                    | the byte and cache-size measures                               | bytes                            |
| `rocksdb-stats`                                                                                                                                    | `stallMicros`                                                  | microseconds, written as seconds |
| `rocksdb-txnlog-stats`                                                                                                                             | the size and byte measures                                     | bytes                            |
| `rocksdb-txnlog-stats`, `fulltext`                                                                                                                 | `purgeOldestFileAgeMs`, `observationAgeMilliseconds`           | milliseconds, written as seconds |
| Harper Pro `cpu-usage`, `gpu-usage`                                                                                                                | observations                                                   | seconds                          |
| Harper Pro `replication-latency`, `profiler-sampling`                                                                                              | observations, `profiler-sampling`'s sum                        | milliseconds, written as seconds |

A measure whose name already says its unit still gets the suffix: `stallMicros` becomes `harper_rocksdb_stats_stallMicros_seconds_total`.

### HTTP responses

Harper counts HTTP responses in one family, `harper_response_total`, with a `status` label beside the others, such as `harper_response_total{path="Product",method="GET",status="200"}`. `get_analytics` still returns them as `response_200`, `response_404` and so on. Each status keeps its own limit of 1,000 label combinations, and its overflow series keeps its status: `harper_response_total{path="(other)",status="500"}`.

### Histogram buckets

For example, `harper_duration_seconds_bucket{le="0.064"}` counts observations up to and including 64 milliseconds for a series.
The fixed upper bounds are powers of four in the recorded unit: 0.015625, 0.0625, 0.25, 1, 4, 16, 64, 256, 1024, 4096, 16384, 65536, 262144, 1048576 and `+Inf`. For a metric recorded in milliseconds, Harper writes them in seconds as exact decimals, from 0.000015625 to 1048.576. OpenMetrics writes a whole-number bound with `.0`, such as `le="4.0"`.
The last bucket equals `harper_duration_seconds_count`. `harper_duration_seconds_sum` uses the reported mean times the count, in seconds.

Use nonnegative observations for histograms. The endpoint skips a histogram row with a negative sum and places nonpositive values in the first bucket of any row it accepts. Skipped histogram rows do not count as capacity losses. `replication-latency` is the local time minus the source's commit time, so clock skew between nodes can make a window's sum negative, and Harper skips that window. For signed custom observations, use `get_analytics` to avoid losing measurements when the reporting window changes.

Bucket counts are exact. Each thread bins every value it records, in 32-bit floating point, and Harper adds the counts. A value counts in the first bucket whose bound it does not exceed.
`harper_duration_seconds_sum` is the reported mean times the count, so it has the recorder's floating-point rounding.

## Storage Tables

Analytics data is stored in one system table in the `system` database:

| Table           | Description                                                                                                                 |
| --------------- | --------------------------------------------------------------------------------------------------------------------------- |
| `hdb_analytics` | Aggregate entries recorded once per aggregation period (a minute by default), summarizing what every thread reported in it. |

The table requires `superuser` permission to query. With [`analytics.history`](#analyticshistory) on, which is the default from v5.5.0 unless [`rollbackVersion`](../configuration/upgrades.md#feature-activation) holds it off, the aggregate entries go to the node's history store and this table gets no new rows. Before v5.5.0 a second table, `hdb_raw_analytics`, held per-second entries; see [Per-thread reports](#per-thread-reports).

## Per-Thread Reports

<VersionBadge type="changed" version="v5.5.0" />

Each thread reports its activity to the main thread about once per second, when there is any. The main thread adds each report, in memory, to the period it arrives in; periods are aligned to the clock (see [`analytics.aggregatePeriod`](#analyticsaggregateperiod)). With [`analytics.history`](#analyticshistory) on, it also adds the report to the [finest window](#analyticshistoryfinestperiod) it arrives in, 5 seconds by default, and stores each window in the history store when it ends, so for the last hour it holds one row per series per window, which `get_analytics` returns for a `bucket_ms` shorter than the period, such as `5000`. With history off, it writes the period's rows to `hdb_analytics` when the period ends, one row per series per aggregation period. The reports themselves are not stored.

Before v5.5.0, every report was written to the `hdb_raw_analytics` table, kept for an hour, and read back by the aggregation. From v5.5.0:

- **`hdb_raw_analytics` is no longer written.** The table is still present in the `system` database. Harper removes the entries an earlier version left in it when the main thread receives its first analytics report after a start, if that is before it begins to shut down, so a node with analytics disabled, or in read-only mode, keeps them, as does a node that stops before any thread has reported; if the removal fails it is logged and tried again at the next start. Once the entries are removed a query against the table returns no rows, and anything that polls it for new entries sees none. Read analytics with [`get_analytics`](./operations.md#get_analytics); for values at a finer resolution than a minute, lower `analytics.aggregatePeriod`.
- **Reports not yet stored are held in memory only.** With [`analytics.history`](#analyticshistory) on, a clean stop stores them (see Stopping, under `analytics.history`), and a killed process loses up to about one finest window (5 seconds by default) and one report interval while the main thread keeps up. With history off, stopping or restarting Harper loses the period in progress, up to one aggregation period, and any finished period still waiting for its aggregation.
- **Memory follows the number of series, not the request rate.** A window holds one row for each series, however many reports arrive. If aggregation falls behind, finished windows wait in memory to be written. Once more than ten periods' worth wait, or they hold more than 50,000 rows between them, the main thread drops the oldest and logs a warning with the number of reports dropped. It never drops the window in progress or the newest finished one, whatever their size.
- **`analytics.aggregatePeriod: 0` stores nothing.** Threads still report, but no period is aggregated and no row is written. Before v5.5.0 that setting still wrote every report to `hdb_raw_analytics`.
- **`analytics.rawRetentionMs` is ignored.** The setting is still accepted, so an existing configuration loads.

A thread reports the samples of a sampled metric (a duration, a size) as counts in fixed buckets, with their exact sum and their smallest and largest value. Bucket `i` holds the samples greater than 2<sup>i/16</sup> and at most 2<sup>(i+1)/16</sup>, so there are 16 buckets for each doubling, covering magnitudes from 2<sup>-64</sup> to 2<sup>64</sup>; a smaller or larger magnitude is counted in the first or last bucket. Harper ignores a recorded number that is `NaN`, infinite or past the 32-bit float range (about 3.4 × 10³⁸), so it is in neither `count` nor the sum. Bucket counts add: the counts of several reports, summed bucket by bucket, are exactly the counts of all their samples taken together. The percentile fields of an aggregate row are read from those sums (see [percentile accuracy](#percentile-accuracy)).

## Aggregate Analytics (`hdb_analytics`)

Aggregate entries are recorded once per minute, combining what all threads reported in the period into one row for each series. While [`analytics.history`](#analyticshistory) is on (the default, unless `rollbackVersion` holds it off) the table gets no new rows, so read with [`get_analytics`](./operations.md#get_analytics) there. Otherwise, use `search_by_conditions` on the `hdb_analytics` table with a broader time range:

```http
POST http://localhost:9925
Content-Type: application/json

{
    "operation": "search_by_conditions",
    "schema": "system",
    "table": "hdb_analytics",
    "conditions": [{
        "search_attribute": "id",
        "search_type": "between",
        "search_value": [1688194100000, 1688594990000]
    }]
}
```

Example aggregate entry:

```json
{
	"period": 60000,
	"metric": "bytes-sent",
	"method": "connack",
	"type": "mqtt",
	"mean": 4,
	"p1": 4,
	"p10": 4,
	"p25": 4,
	"median": 4,
	"p75": 4,
	"p90": 4,
	"p95": 4,
	"p99": 4,
	"p999": 4,
	"count": 1,
	"id": 1688589569646,
	"time": 1688589569646
}
```

<VersionBadge type="changed" version="v5.4.0" />

Gauges that each thread reports and aggregation sums across threads (`memory`, `read-transaction-queue-depth`, `write-transaction-queue-depth`, `mqtt-connections`, and `ws-connections`) carry the aggregation `period` on their aggregate rows; before v5.4.0 it read `0`. Aggregate `memory` and queue-depth rows also no longer carry `threadId`, which held the sum of the reporting threads' ids.

### Percentile accuracy

<VersionBadge type="changed" version="v5.5.0" />

The percentile fields of an aggregate row (`p1`, `p10`, `p25`, `median`, `p75`, `p90`, `p95`, `p99`, `p999`) are read from the summed [bucket counts](#per-thread-reports) of every sample that all threads recorded in the period. Each one is the value of the bucket that holds the sample at that rank, kept within the period's smallest and largest sample, so it is within 2.17% of that sample. A series whose samples are all equal reads that value at every percentile. The bound holds for magnitudes from 2<sup>-64</sup> to 2<sup>64</sup>, and the ranks are taken over the finite samples.

Before v5.5.0, each thread reported at most ten points a second and the aggregate interpolated between the points of all reports, which read high: by 10% to 40% at most percentiles in Harper's own measurements of skewed series, and by more at `p1` and at the tail of a heavy-tailed one. The percentile values of an unchanged workload are therefore different from v5.5.0 on, and mostly lower. `mean`, `count` and the field names are unchanged.

## Standard Metrics

Harper automatically tracks the following metrics for all services. Applications can also define custom metrics via [`server.recordAnalytics()`](../http/api.md#serverrecordanalyticsvalue-metric-path-method-type).

### HTTP Metrics

| `metric`             | `path`        | `method`       | `type`                      | Unit  | Description                                                                                                                  |
| -------------------- | ------------- | -------------- | --------------------------- | ----- | ---------------------------------------------------------------------------------------------------------------------------- |
| `duration`           | resource path | request method | `cache-hit` or `cache-miss` | ms    | Duration of request handler                                                                                                  |
| `duration`           | route path    | request method | `fastify-route`             | ms    | Duration of Fastify route handler                                                                                            |
| `duration`           | operation     |                | `operation`                 | ms    | Duration of Operations API operation                                                                                         |
| `request-time`       | resource path | request method | `cache-hit` or `cache-miss` | ms    | Time from dispatch to response ready, request queue wait included (see [`request-time`](#request-time))                      |
| `request-time`       | route path    | request method | `fastify-route`             | ms    |                                                                                                                              |
| `request-time`       | operation     |                | `operation`                 | ms    |                                                                                                                              |
| `duration-by-thread` |               |                |                             | ms    | `duration` per worker thread across all its requests, in aggregate rows only (see [per-thread metrics](#per-thread-metrics)) |
| `success`            | resource path | request method |                             | %     | Percentage of successful requests                                                                                            |
| `success`            | route path    | request method | `fastify-route`             | %     |                                                                                                                              |
| `success`            | operation     |                | `operation`                 | %     |                                                                                                                              |
| `bytes-sent`         | resource path | request method |                             | bytes | Response bytes sent                                                                                                          |
| `bytes-sent`         | route path    | request method | `fastify-route`             | bytes |                                                                                                                              |
| `bytes-sent`         | operation     |                | `operation`                 | bytes |                                                                                                                              |
| `transfer`           | resource path | request method | `operation`                 | ms    | Duration of response transfer                                                                                                |
| `transfer`           | route path    | request method | `fastify-route`             | ms    |                                                                                                                              |
| `transfer`           | operation     |                | `operation`                 | ms    |                                                                                                                              |
| `socket-routed`      |               |                |                             | %     | Percentage of sockets immediately routed                                                                                     |
| `tls-handshake`      |               |                |                             | ms    | TLS handshake duration                                                                                                       |
| `tls-reused`         |               |                |                             | %     | Percentage of TLS sessions reused                                                                                            |
| `cache-hit`          | table name    |                |                             | %     | Percentage of cache hits                                                                                                     |
| `cache-resolution`   | table name    |                |                             | ms    | Duration of resolving uncached entries                                                                                       |

#### `request-time`

<VersionBadge version="v5.4.0" />

`request-time` measures from when Harper dispatches a request to when its response is ready, before the body is sent: the handler time that `duration` records, plus any wait in the HTTP request queue that [`http.requestQueueLimit`](../http/configuration.md#httprequestqueuelimit) bounds. It is recorded only for requests that pass through that queue, which are those with a method other than `GET`, `HEAD`, and `OPTIONS`, and only when analytics is enabled as the request arrives. It does not include the TLS handshake, request parsing, or any wait for the event loop before dispatch; [`event-loop-delay`](#per-thread-metrics) covers that wait. For a request that Node's HTTP server hands to a Fastify route, it also includes the Harper request chain that ran first, such as authentication; a request the uWS backend hands to Fastify records no `request-time`. An aggregate row carries `mean` and percentiles in milliseconds and a `count` of requests. It is not recorded on Bun.

### MQTT / WebSocket Metrics

| `metric`           | `path` | `method`     | `type` | Unit  | Description                                      |
| ------------------ | ------ | ------------ | ------ | ----- | ------------------------------------------------ |
| `mqtt-connections` |        |              |        | count | Number of open direct MQTT connections           |
| `ws-connections`   |        |              |        | count | Number of open WebSocket connections             |
| `connection`       | `mqtt` | `connect`    |        | %     | Percentage of successful direct MQTT connections |
| `connection`       | `mqtt` | `disconnect` |        | %     | Percentage of explicit direct MQTT disconnects   |
| `connection`       | `ws`   | `connect`    |        | %     | Percentage of successful WebSocket connections   |
| `connection`       | `ws`   | `disconnect` |        | %     | Percentage of explicit WebSocket disconnects     |
| `bytes-sent`       | topic  | mqtt command | `mqtt` | bytes | Bytes sent for a given MQTT command and topic    |

#### MQTT Refusals, Disconnects, and Delivery Health

<VersionBadge version="v5.5.0" />

| `metric`                | `path` | `method`                                         | Unit  | Description                                                                          |
| ----------------------- | ------ | ------------------------------------------------ | ----- | ------------------------------------------------------------------------------------ |
| `mqtt-refused`          | reason | `connect`, `certificate`, `subscribe`, `publish` | count | A refused connection, client certificate, SUBSCRIBE filter, or PUBLISH, by reason    |
| `mqtt-disconnect`       | cause  |                                                  | count | The end of an accepted connection, by cause                                          |
| `mqtt-backpressure`     |        |                                                  | count | Deliveries that found the connection's socket buffer full and waited for it to drain |
| `mqtt-delivery-latency` |        |                                                  | ms    | Time from a message's write to its delivery being written to a subscriber, sampled   |
| `mqtt-subscriptions`    |        |                                                  | count | Subscriptions held by connected sessions (gauge, `subscriptions`)                    |
| `mqtt-backlog`          |        |                                                  | count | Unacknowledged and queued messages of connected sessions (gauge, see below)          |
| `mqtt-backlog-peak`     |        |                                                  | count | The largest backlog of any one connected session (gauge, see below)                  |

The `mqtt-refused`, `mqtt-disconnect`, and `mqtt-backpressure` rows count events: read `count` (equal to `total`). Any `ratio` they carry is 1 and is not a success rate. The existing `connection` rows keep their success percentages.

`mqtt-refused` methods:

- `connect`: the connection was refused, once per connection. This includes a TLS handshake that Harper rejected on the MQTT secure port, which never reaches MQTT, and a connection that sent anything other than a valid CONNECT first. A TLS handshake that fails on the HTTP port, which MQTT over WebSocket shares, is not counted. A connection that a worker turns away because it is [shutting down](../mqtt/overview.md) is counted under `shutdown`.
- `certificate`: the client certificate failed verification after the handshake ([`mtls.certificateVerification`](../security/certificate-verification.md)), failed TLS verification when `mtls.required` is off, or names no user. The connection continues, and can still be admitted by the credentials in its CONNECT; if it is then refused, that refusal is counted too, under `connect`.
- `subscribe`: one refused filter in a SUBSCRIBE packet.
- `publish`: one refused PUBLISH, at any QoS. A QoS 2 PUBLISH past the Receive Maximum ends the connection instead, and is counted as a `protocol-error` disconnect.

Every `path` value is one of these, so the number of rows is bounded and a row never names a client, user, topic, or certificate:

| Reason                    | Refused because                                                                                                                        |
| ------------------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| `bad-credentials`         | The username and password were rejected, or the WebSocket upgrade's credentials were                                                   |
| `authentication-required` | The CONNECT carried no credentials and `mqtt.requireAuthentication` is on                                                              |
| `not-authorized`          | `authorizeClient` or the resource's permissions denied it                                                                              |
| `certificate-missing`     | A client certificate is required and none was presented                                                                                |
| `certificate-untrusted`   | The certificate does not chain to a trusted certificate authority                                                                      |
| `certificate-expired`     | The certificate is expired or not yet valid                                                                                            |
| `certificate-revoked`     | The certificate was revoked                                                                                                            |
| `certificate-unverified`  | Revocation could not be checked and verification fails closed, or, over WebSocket, verification failed                                 |
| `tls-handshake`           | The TLS handshake failed for another reason, such as no shared protocol version or cipher                                              |
| `protocol-error`          | A packet before the CONNECT, a malformed packet, a second CONNECT, or more data than Harper holds for a connection it has not accepted |
| `protocol-version`        | The CONNECT asked for an unsupported MQTT protocol version                                                                             |
| `shutdown`                | The worker was shutting down or restarting: a CONNECT answered with `0x88` (server unavailable), or a new connection closed on arrival |
| `session-failure`         | The session could not be started, such as an earlier connection for the client id not finishing in time                                |
| `topic-invalid`           | No resource serves the topic                                                                                                           |
| `payload-invalid`         | The PUBLISH payload could not be decoded in the connection's content type                                                              |
| `server-error`            | The server failed the request, including an authentication backend failing                                                             |

A TLS client that disconnects before completing the handshake (as a TCP health check does) is not counted.

`mqtt-disconnect` counts each connection whose CONNECT was accepted exactly once, so refused connections are not disconnects:

| Cause               | The connection ended because                                                                                                        |
| ------------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| `client-disconnect` | The client sent DISCONNECT                                                                                                          |
| `connection-lost`   | The client closed or lost the connection without DISCONNECT                                                                         |
| `keepalive-timeout` | The client sent nothing for one and a half keepalive intervals                                                                      |
| `takeover`          | A newer connection with the same client id took over the session                                                                    |
| `shutdown`          | Harper or its worker threads shut down or restarted; counted when the shutdown starts, before the close lands                       |
| `protocol-error`    | After its CONNECT was accepted, the client sent a malformed packet, sent a second CONNECT, or broke a limit such as Receive Maximum |
| `socket-error`      | The socket failed                                                                                                                   |
| `server-error`      | Harper ended the session after a delivery or subscription failure                                                                   |

A forced exit that skips the shutdown sequence can lose the last second of these counts.

`mqtt-delivery-latency` samples about one delivery in 31 on each thread, alternating strides of 31 and 30 so a fixed fan-out does not always sample the same subscriber, and at most 1,000 per second, so its cost does not grow with traffic. It measures from the write's transaction timestamp to the moment Harper writes the delivery to the subscriber's connection, not to the client receiving it. That timestamp is taken when the transaction starts writing, so time a transaction stays open before it commits is included. It is compared with the server's clock, so a write replicated from another node shifts by the clock difference between the two, and a `table.lock()` floor ahead of the clock (up to `storage.maxLockClockSkew`) can make a delay read as 0. A delivery that is never written, because the connection closed first, is not sampled. It covers deliveries of writes, including a durable session catching up after it reconnects, and skips retained state sent when a subscription starts and messages an application resource yields without a transaction timestamp.

`mqtt-subscriptions`, `mqtt-backlog` and `mqtt-backlog-peak` are gauges each thread computes from its connected sessions when it reports. Aggregation sums `mqtt-subscriptions` and `mqtt-backlog` across threads, like `mqtt-connections`. It keeps one `mqtt-backlog-peak` row per thread, with a `thread` field, since a sum of maxima would overstate them: take the largest value across threads.

| Row                 | Field               | Description                                                                            |
| ------------------- | ------------------- | -------------------------------------------------------------------------------------- |
| `mqtt-backlog`      | `unacknowledged`    | QoS 1 and 2 deliveries awaiting acknowledgement (in a durable session, every one sent) |
| `mqtt-backlog`      | `queued`            | Messages waiting in subscriptions to be sent                                           |
| `mqtt-backlog`      | `waitingOnDrain`    | Connections whose socket buffer is full at the moment of the report                    |
| `mqtt-backlog-peak` | `maxUnacknowledged` | The most any one session on the thread has unacknowledged                              |
| `mqtt-backlog-peak` | `maxQueued`         | The most any one session on the thread has queued                                      |

These cover connected sessions only. A durable session whose client is disconnected holds no state in memory, so the messages it will receive when it reconnects are not counted. A thread reports these gauges each second while it has a connected session. When its last session leaves it reports zeros for two seconds, then none until a session connects; an aggregated row covering that moment can still show earlier values, so treat a thread with no newer row as 0. Being sampled once a report, a queue that fills and empties between reports is not seen.

### Subscription Metrics

<VersionBadge version="v5.4.4" />

| `metric`                | `path`                                  | `method` | `type` | Unit  | Description                                                                                                                                                                                                              |
| ----------------------- | --------------------------------------- | -------- | ------ | ----- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `subscription-overflow` | `sse`, `ws`, `mqtt`, `ndjson` or `http` |          |        | count | Subscribers disconnected for falling more than [`subscriptions.maxQueuedEvents`](../configuration/options.md#subscriptions) behind; `http` is a subscription streamed in any other format (JSON, CBOR, MessagePack, CSV) |

An MQTT connection closed for an overflow is also counted in `mqtt-disconnect`, under the `server-error` cause.

### Replication Metrics

| `metric`              | `path`              | `method`      | `type`    | Unit  | Description                                                |
| --------------------- | ------------------- | ------------- | --------- | ----- | ---------------------------------------------------------- |
| `bytes-sent`          | node.database       | `replication` | `egress`  | bytes | Bytes sent for replication                                 |
| `bytes-sent`          | node.database       | `replication` | `blob`    | bytes | Bytes sent for blob replication                            |
| `bytes-received`      | node.database       | `replication` | `ingress` | bytes | Bytes received for replication                             |
| `bytes-received`      | node.database       | `replication` | `blob`    | bytes | Bytes received for blob replication                        |
| `replication-latency` | node.database.table |               | `ingest`  | ms    | Time difference from source commit timestamp to local time |

### Storage Metrics

<VersionBadge version="v5.2.0" />

| `metric`                  | `path` | `method` | `type` | Unit | Description                                                         |
| ------------------------- | ------ | -------- | ------ | ---- | ------------------------------------------------------------------- |
| `transaction-commit-time` |        |          |        | ms   | RocksDB write-commit duration, submit to settle, per commit attempt |

`transaction-commit-time` is recorded on the RocksDB asynchronous commit path only; it is not
emitted for LMDB-backed databases, and not for the synchronous `commitSync()` path used during
transaction-log replay. Each sample covers one commit attempt, not one logical write transaction — a
sample is recorded whether the attempt succeeds or fails, and a transient-conflict retry records its
own sample, so `count` can exceed the number of logical writes. A sample is only recorded once an
attempt settles, so a commit that is still outstanding contributes nothing yet. Its percentiles
(`p1`, `p10`, `p25`, `median`, `p75`, `p90`, `p95`, `p99`, `p999`) are on the aggregate rows,
written once per aggregation period. With the default
[`analytics.aggregatePeriod`](#analyticsaggregateperiod) of 60 seconds, those alerts can observe new
aggregate values no more than once per minute.

The metric shares a timebase with the RocksDB storage engine's overload guard. When a tracked
outstanding commit on a thread exceeds
[`storage.maxTransactionQueueTime`](../database/storage-tuning.md#storagemaxtransactionqueuetime)
(default 45s), Harper rejects new record updates and publishes from new application requests on that
thread with `Outstanding write transactions have too long of queue, please try again later` (HTTP
503). Deletes and writes applied from a canonical source (e.g. replication or a caching source)
bypass this check. The same duration also limits how long a write keeps retrying conflicts with other
writes, which fails with a separate 503, code `TRANSACTION_COMMIT_CONFLICT_TIMEOUT`; see
[`storage.rocks.transactionLogAbortMarkers`](../database/storage-tuning.md#storagerockstransactionlogabortmarkers).

<VersionBadge type="changed" version="v5.2.1" />

Beginning with v5.2.1, the guard tracks every outstanding commit attempt on the thread, including
conflict retries and chained commits, and rejects once the oldest tracked attempt exceeds the limit.
In v5.2.0, only one commit per thread was tracked at a time, so an attempt submitted while another
was already outstanding could be omitted from overload detection.

A rising `p99`/`p999` signals commits are taking longer to drain — from write volume, large
transactions, or a saturated storage volume — and provides an early warning to shed or throttle
write load. However, a wedged commit contributes no sample until it settles —
[`write-transaction-queue-depth`](#transaction-queue-depth-metrics) stays elevated instead. Use this
distribution with the server log: the "Rejecting writes on this thread" error is the authoritative
signal when the guard trips. Tune the threshold against a baseline for your workload.

### Per-Thread Metrics

<VersionBadge version="v5.4.0" />

| `metric`             | Key attributes              | Other    | Unit | Description                                                                               |
| -------------------- | --------------------------- | -------- | ---- | ----------------------------------------------------------------------------------------- |
| `event-loop-delay`   | `mean`, `maxDelay`, `count` | `thread` | ms   | How late the thread's event loop ran a 20 ms timer, on average and at worst               |
| `duration-by-thread` | `mean`, `count`             | `thread` | ms   | Handler `duration` across every request one worker thread handled, in aggregate rows only |

Each aggregate row names its thread in `thread`, the thread's `worker_threads` `threadId`, which changes when a worker is replaced.

`event-loop-delay` comes from Node's [`monitorEventLoopDelay`](https://nodejs.org/api/perf_hooks.html#perf_hooksmonitoreventloopdelayoptions), which fires a timer every 20 ms. `mean` and `maxDelay` are the milliseconds by which it fired late, so an idle thread reads about 0, and `count` is the number of timer firings, not requests. A thread reports an entry only in a second in which it recorded other analytics. The measurement restarts with each report, and again when activity resumes after a quiet gap of more than a second, so a stall during that gap is not reported. A stall that begins in the same loop turn as that restart, or as a report's flush, is not measured either. An aggregate row carries the count-weighted `mean`, the largest `maxDelay` in the period, and the summed `count`, with no percentiles. It is not recorded on Bun.

`duration-by-thread` exists only as an aggregate row (in `hdb_analytics`, or in the history store with [`analytics.history`](#analyticshistory) on): aggregation combines every `duration` entry a thread recorded in the period into one row for that thread, with the total `count` and the count-weighted `mean`, and keeps no percentiles. The per-path detail for each thread is not kept (before v5.5.0 it was in `hdb_raw_analytics`). The `duration` rows are unchanged, so do not add the two together.

### Resource Usage Metrics

| `metric`                        | Key attributes                                                                                   | Other               | Unit    | Description                                                                                                                                                                                                                       |
| ------------------------------- | ------------------------------------------------------------------------------------------------ | ------------------- | ------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `cpu-usage`                     | `mean`, `count`                                                                                  | `path`, `method`    | seconds | CPU time the Harper Pro profiler attributes to Harper code (`path: harper`), application code (`path: user`), a hot function (`path: <file>:<line>`), or child processes (`method: child-processes`, Linux only)                  |
| `database-size`                 | `size`, `used`, `free`, `audit`                                                                  | `database`          | bytes   | Database file size breakdown                                                                                                                                                                                                      |
| `main-thread-utilization`       | `idle`, `active`, `taskQueueLatency`, `rss`, `heapTotal`, `heapUsed`, `external`, `arrayBuffers` | `time`              | various | Main thread resource usage: idle/active time, queue latency, and memory breakdown                                                                                                                                                 |
| `profiler-sampling`             | `total`, `count`                                                                                 |                     | ms      | New in v5.4.0. Time the Harper Pro CPU profiler sampled the worker since its previous entry, with `count` 1; that entry's `utilization` is inflated (see [`utilization` and the CPU profiler](#utilization-and-the-cpu-profiler)) |
| `read-transaction-queue-depth`  | `depth`, `maxDepth`                                                                              |                     | count   | Open tracked transactions holding a read handle (see [transaction queue depth](#transaction-queue-depth-metrics))                                                                                                                 |
| `resource-usage`                | (see below)                                                                                      |                     | various | Node.js process resource usage (see [resource-usage](#resource-usage-metric))                                                                                                                                                     |
| `storage-volume`                | `available`, `free`, `size`                                                                      | `database`          | bytes   | Storage volume size breakdown                                                                                                                                                                                                     |
| `table-size`                    | `size`                                                                                           | `database`, `table` | bytes   | Table file size                                                                                                                                                                                                                   |
| `utilization`                   |                                                                                                  |                     | %       | Percentage of time the worker thread was processing requests; inflated while the Harper Pro CPU profiler samples the thread (see [`utilization` and the CPU profiler](#utilization-and-the-cpu-profiler))                         |
| `write-transaction-queue-depth` | `depth`, `maxDepth`                                                                              |                     | count   | In-flight write transaction commits (see [transaction queue depth](#transaction-queue-depth-metrics))                                                                                                                             |

#### Transaction Queue Depth Metrics

<VersionBadge version="v5.2.0" />

`write-transaction-queue-depth` and `read-transaction-queue-depth` expose how many transactions are
in flight against the storage engine per worker thread — a concurrency and throughput signal, not a
reliable predictor on their own of the `Outstanding write transactions have too long of queue, please
try again later` (HTTP 503) rejection: `maxDepth` amplitude reflects concurrent commits, not whether
any single one is approaching the
[`storage.maxTransactionQueueTime`](../database/storage-tuning.md#storagemaxtransactionqueuetime)
duration limit (default 45s) that actually trips the 503.

[`transaction-commit-time`](#storage-metrics) records each commit's submit-to-settle duration on
that same clock, and a rising `p99`/`p999` is a leading indicator of _gradual_ slowdowns approaching
that limit. It doesn't help with a single commit that hangs indefinitely, though: the metric only
records once a commit settles, so a genuinely wedged commit contributes no sample at all, while
`write-transaction-queue-depth`'s `depth` stays elevated on that thread for as long as the commit
remains outstanding. Harper also logs `Rejecting writes on this thread: a commit has been outstanding
for ...` once per stuck commit when the 503 check itself fires, which is the authoritative signal for
that specific failure.

| Field      | Unit  | Description                                             |
| ---------- | ----- | ------------------------------------------------------- |
| `depth`    | count | Instantaneous depth sampled at emit time                |
| `maxDepth` | count | High-water mark since this thread's last emitted sample |

- **`write-transaction-queue-depth`** counts write commits handed to the storage engine whose commit
  promises have not yet settled — how many commits this thread is juggling concurrently. This is
  in-flight, not durability: a settled commit promise means the storage engine accepted the write,
  not that it has been synced to disk.
- **`read-transaction-queue-depth`** counts concurrently open tracked transactions holding a read
  handle, including write transactions and transactions opened with snapshot disabled. A high count
  can mean either many short-lived transactions or a few long-lived ones — the count alone can't
  distinguish them, so use it as a concurrency signal; a duration-based metric would be needed to
  identify a single transaction held open long enough to hold back compaction.

Both metrics are gauges tracked only on the RocksDB write/read path, sampled per worker thread, so
activity against LMDB-backed databases is not counted at all. On a mixed install they report RocksDB
traffic only and silently under-count. They also carry no `database` dimension, so a reported depth
cannot be attributed to a specific database. On an install with no RocksDB databases
(`storage.engine: lmdb`), both always read `0` — indistinguishable from a healthy, empty queue —
regardless of actual read/write load. All per-thread analytics reporting, including these gauges,
piggybacks on the thread having recorded some other analytics-eligible activity in the period — a
thread with no recordable activity in a given second emits no row at all rather than an explicit
`depth: 0`. Absence of a sample is not the same as a healthy reading, particularly for
`read-transaction-queue-depth` on an otherwise-quiet thread holding a single long-lived read.

<VersionBadge type="changed" version="v5.5.0" />

An aggregate row sums, across threads, each thread's highest `maxDepth` in the period and each
thread's mean `depth`. The per-thread peaks need not have happened at the same moment, so the summed
`maxDepth` is an upper bound on the node's concurrent depth, and one thread's brief spike shows as that
thread's share of it. With [`analytics.history`](#analyticshistory) on, the threads are summed in each
finest-tier window (5 seconds by default), and the period's `maxDepth` is the largest of those sums. For a finer view, lower [`analytics.aggregatePeriod`](#analyticsaggregateperiod).
Before v5.5.0 the per-second, per-thread values could be read from `hdb_raw_analytics`, which is no
longer written (see [Per-thread reports](#per-thread-reports)). Tune the concrete alert threshold
against a baseline for your workload, since absolute depth scales with worker-thread count and
per-transaction size.

#### `resource-usage` Metric

Includes everything returned by Node.js [`process.resourceUsage()`](https://nodejs.org/api/process.html#processresourceusage) (with `userCPUTime` and `systemCPUTime` converted to milliseconds), plus:

| Field            | Unit | Description                                 |
| ---------------- | ---- | ------------------------------------------- |
| `time`           | ms   | Unix timestamp when the metric was recorded |
| `period`         | ms   | Duration of the measurement period          |
| `cpuUtilization` | %    | CPU utilization (user + system combined)    |

#### `utilization` and the CPU profiler

<VersionBadge type="changed" version="v5.4.0" />

Harper Pro's CPU profiler (see [`analytics.profiling`](#analyticsprofiling)) samples a worker's stack with a timer signal, and while it runs the worker's event-loop idle time is under-counted, so `utilization` reads high: an idle worker can report 70%. The profiler captures one and two `aggregatePeriod`s after application load and then every thousand periods, about 16.7 hours at the default 60 seconds. It now samples only for one period before each capture: from application load until the second capture, and then for one period in every thousand.

A worker's report carries a `profiler-sampling` entry when its `utilization` sample overlapped sampling. The period's aggregate `profiler-sampling` row has the milliseconds sampled, summed over the node's workers, in `total`, and the number of reports that overlapped sampling in `count`. An aggregate `utilization` row includes those reports, so when using `utilization` as a load signal, discard a period whose `profiler-sampling` row has a `count` above 0, or set `analytics.profiling: false`. Before v5.5.0 the flagged per-second entries could be set aside one by one in `hdb_raw_analytics`.

## Full-text Analytics

<VersionBadge version="v5.4.0" /> <EngineBadge engines="RocksDB" />

The optional `fulltext` metric reports native search/indexing operations, queues and phases, wrapper logical batches and preparation failures, and cached reader observations. [Configure `analytics.fullText`](../configuration/options.md#analyticsfulltext) to enable it. The omitted block creates no polling timer or full-text export; native accounting still accumulates. Operator collection and persistence also require Harper analytics to be enabled on a writable node: `analytics.aggregatePeriod: -1` disables analytics, and read-only mode (`storage.readOnly`, `HARPER_READONLY` or the `--readonly` flag) disables it. Collection uses already-open handles and never opens a cold index.

The implied cadence is 60 seconds per handle, staggered across writers and readers. Rows use the existing analytics pipeline, retention and protected [analytics operations](./operations.md). Synchronous snapshots and export have measurable cost; qualify your index count and cadence before enabling them broadly. No production overhead bound is implied.

Read the metric with:

```json
{
	"operation": "get_analytics",
	"metric": "fulltext"
}
```

Rows are flat JSON scalars. `path` is `<database>.<table>/<index>`, with each component percent-encoded and literal dots escaped (`a.b` becomes `a%2Eb`) to keep names distinct. Ordinary names such as `catalog.Product/search` retain that form. Labels with unencodable components or more than 256 encoded bytes use the existing `index:<sha256>` fallback; `method` is `writer` or `reader`. Aggregate rows retain the originating worker `thread`, a bounded-lifetime `series` reset marker and actual `sampledAt` time. Rollups select the newest cumulative row per worker/index/role instead of averaging its counters.

| Field example                                   | Interpretation                                                                        |
| ----------------------------------------------- | ------------------------------------------------------------------------------------- |
| `native_operations_search_completed`            | Cumulative completed native search count.                                             |
| `native_operations_search_queue_sumNanoseconds` | Cumulative native search queue time.                                                  |
| `logicalBatches_completed`                      | Cumulative completed wrapper batches; one batch can contain multiple native frames.   |
| `native_queues_ordinarySearch_commands`         | Current observed queue occupancy, not a cumulative count.                             |
| `native_reader_snapshotBytes`                   | Cached bytes for the observed reader snapshot, not directory size or resident memory. |

Exact bigint counters, nanoseconds, bytes, histogram counts and finite bounds are decimal strings. Decode counters with `BigInt`. Calculate a rate only between complete, available observations of the same `series`, using their exact counter difference and actual `sampledAt` elapsed time. Check integer safety before converting a difference to a JavaScript number. A new series, unavailable sample or incomplete coverage requires a new baseline; a missing interval is not zero activity.

Check `available` and `collectionError` before interpreting observations; `observationAgeMilliseconds` identifies retained data. `activeHandles` and `closingHandles` count handles in that worker/index/role group. `native_reader_snapshotBytesPending` means a byte observation is still pending, not zero bytes. `native_reader_snapshotBytesError` and `native_reader_snapshotBytesAgeNanoseconds` describe that cached observation separately.

`complete: false` flags lost final-handle counts. The next successful live observation starts a new `series` and restores complete coverage; use that observation as a new rate baseline.

Pending rows coalesce in a 128-row buffer per worker, dropping the oldest by first pending insertion on overflow; updating a pending row retains its position. While a group still has live handles, dropping a pending row preserves its cumulative counters for the next observation. After its last handle closes, losing its final pending row can lose those final totals; no later observation or `complete: false` row is guaranteed. `droppedRows` counts buffer evictions per worker and is repeated on its rows; do not sum it across indexes or roles. Workers and the receiving main thread enforce their current collection policy independently. During configuration transitions, the receiver can discard exported rows; those policy-filtered rows are not included in `droppedRows`.

Null can mean unavailable data, an empty queue's oldest age, or the unbounded final histogram bucket. Histogram buckets are noncumulative; their changes cover only intervals when histogram recording was enabled. Harper does not invent percentiles.

Reader reopen and overlapping retired readers carry counters forward while their logical series remains alive. Reader document/segment/generation gauges use the newest eligible observation rather than summing duplicate snapshots. Queue occupancy (`commands` and `bytes`), capacities (`maxCommands` and `maxBytes`) and operation `dispatched` gauges sum live handles of the same role; oldest age uses their maximum. During a reader reopen, overlapping live handles can therefore increase the reported capacity. Shared queue capacities also overlap between ordinary and expensive search, so do not add those capacities or interpret them as a process-wide budget.

Optional histogram recording and reader-byte observation default to off. Byte values can remain pending until a successful index publication or reader reload; enabling observation does not trigger either operation. Setting `analytics.fullText.enabled: false` removes its scheduled collection and export and disables options no remaining internal consumer needs on live handles. Disabling Harper analytics (`aggregatePeriod: -1`) also disables collection and export requested by `analytics.fullText`. A synchronous observation already executing completes, and a closing handle keeps its last options until close settles. Internal consumers are implementation hooks, not a public SDK or subscription API or a requirement for operators to enable analytics; consumer-only collection does not enable persistent analytics.

A `logicalBatches_completed` count describes wrapper batches; `logicalBatches_encodedFrames` and `native_operations_applyFrame_completed` describe transport frames at different stages, not additional batches. One batch can contain several frames, and direct low-level frames have no logical batch, so do not add these counts. Native operation execution timing includes phase work such as commit, reader reload or teardown; do not add `native_phases_*_sumNanoseconds` to the enclosing `native_operations_*_execution_sumNanoseconds`. Do not sum reader document counts across workers. Generation IDs are not source-log positions or freshness timestamps. Metrics do not replace [index readiness](../full-text-search/configuration.md#inspecting-an-index) or [freshness and catch-up controls](../full-text-search/querying.md#freshness-controls). Detailed automatic merge statistics, native cancellation and per-index RSS are unsupported. Query text, terms, record IDs, users, raw cursors, filesystem paths and raw exception messages are not exported labels.

## Custom Metrics

Applications can record custom metrics using the `server.recordAnalytics()` API. See [HTTP API](../http/api.md) for details.

### Declaring a metric

<VersionBadge version="v5.5.0" />

Declare a custom metric once, when your component loads and before it records, to name its labels, give its unit and describe it for `/metrics`:

```js
server.describeAnalytics('order-latency', {
	labels: { path: 'route', method: 'region' },
	unit: 'milliseconds',
	description: 'Time to place an order.',
});

server.recordAnalytics(elapsedMilliseconds, 'order-latency', '/orders', 'eu-west');
```

`/metrics` then reports `harper_order_latency_seconds_bucket{route="/orders",region="eu-west",le="0.064"}` and the rest of the histogram in seconds, with the description as its `# HELP` text. [`describe_metric`](./operations.md#describe_metric) returns the declaration. `get_analytics` rows do not change: they keep `path`, `method` and `type` and the recorded milliseconds.

- `labels` names the `path`, `method` and `type` slots. A name matches `[a-zA-Z_][a-zA-Z0-9_]*`, has at most 32 characters and differs from the other two slots' names. `le`, `quantile` and names starting with `__` are reserved. A slot you do not name keeps its default name.
- `unit` is `seconds`, `milliseconds`, `bytes` or `ratio` (a fraction from 0 to 1). Harper writes milliseconds as seconds. It applies to the values recorded with `recordAnalytics` and to the sum of a count-and-total metric, never to a count or to a named field. Leave it out for a value without a unit.
- `description` is one line of 1 to 1,000 characters.

An invalid declaration throws a `TypeError`. The call returns nothing; `describe_metric` shows the declaration in effect. A declaration applies to the whole process from the main thread or any worker thread Harper starts, and lasts until the process restarts; Harper does not store it. The first declaration of a metric wins: a different one later, including one for a built-in metric, logs one warning and changes nothing. Once `/metrics` has reported a metric, its names stay fixed until a restart, so a declaration arriving after that is ignored with a warning. A declaration reserves no names: if its unit gives a metric a name that a built-in metric or a metric reported earlier writes, such as `memory_heapUsed` with `unit: 'bytes'` (`harper_memory_heapUsed_bytes` belongs to the built-in `memory` metric), `/metrics` leaves out that family of the metric and logs a warning.

## Analytics Configuration

The `analytics` configuration section controls aggregation, replication, storage-volume sampling and optional [full-text collection](#full-text-analytics). All options are optional.

```yaml
analytics:
  aggregatePeriod: 60
  storageInterval: 10
  replicate: false
  profiling: true
  logging:
    level: info
```

### `analytics.aggregatePeriod`

Type: `number` (seconds)

Default: `60`

The length of one aggregation period: how often Harper writes what the threads reported, to the `hdb_analytics` summary table or, with [`analytics.history`](#analyticshistory) on, to the history store's tier 1. Lowering this gives higher-resolution aggregate data at the cost of more frequent aggregation work and more rows in `hdb_analytics` (or more records in the store). With `0`, analytics are collected and never aggregated or stored; `-1` disables analytics.

From v5.5.0 periods are aligned to the clock: each starts at a whole multiple of its length since the epoch, so a 60-second period runs from one minute to the next, and a restart continues the period that was running instead of starting a new one. Before v5.5.0 a period started when its first report arrived. With [`analytics.history`](#analyticshistory) on, a new period length starts tier 1 empty, as a new [`historyTiers`](#analyticshistorytiers) `period` does for its tier: the entries of the old length are not read while the setting differs, and expire by their retention. Tiers 2 and 3, at an unchanged `period`, keep what they had rolled up of that time. What tier 2 had not rolled up when Harper stopped (about the last 11 minutes at most with the default settings, and more if rollups had been failing) is missing from reads, unless both lengths have a finest tier with the same window (the default 5 seconds serves 60 and 30) that still holds it: later rollups then fill tier 1 from that finest tier again, and add it to the tier-2 buckets not yet written (except a rebuilt period that straddles the end of tier 2's newest bucket, which can happen when the new length does not divide tier 2's `period`). If you set the old length back, tier 1 reads what is left of its old entries and is filled from what its own finest tier still holds; time at the other length that this does not fill is a gap in reads that use tier 1. See [how `bucket_ms` and the time range select a tier](./operations.md#analytics-history).

### `analytics.storageInterval`

Type: `number`

Default: `10`

Number of aggregation cycles between disk-volume measurements. With the default `aggregatePeriod` of `60` and `storageInterval` of `10`, Harper records `database-size`, `table-size`, and `storage-volume` metrics every 10 minutes. Set to `0` to disable storage-volume sampling entirely — useful when running on systems where `statfs` is expensive or unavailable (e.g., some FUSE mounts). The `node-storage` metric walks the whole root directory, so a cycle starts that walk and does not wait for it: the size is stored by the first cycle after the walk finishes.

### `analytics.replicate`

Type: `boolean`

Default: `false`

When enabled, aggregate analytics entries are replicated across the cluster so a single peer can answer aggregate queries for the whole topology. Enable when running a centralized analytics consumer; leave disabled in large clusters to avoid replication overhead for high-cardinality metrics. Set it on every node, and restart Harper right after changing it (a config reload before the restart can stop history without starting replication): a node without it neither sends its entries nor takes those of others. While it is `true`, [`analytics.history`](#analyticshistory) stays off.

Before v5.5.0, a configuration without the key replicated, which is possible on a node first installed on 4.5 or earlier. Such a node stops replicating `hdb_analytics` when it is upgraded to v5.5.0, whatever `rollbackVersion` says; set the key to `true` before the upgrade to keep it replicating. See [what a cluster sees during a rolling upgrade](/release-notes/v5-lincoln/5.5#queries-on-the-analytics-tables-see-no-new-rows-after-the-upgrade).

### `analytics.history`

<VersionBadge version="v5.5.0" />

Type: `boolean`

Default: on, for a new install and for a node upgraded in place; off while [`rollbackVersion`](../configuration/upgrades.md#feature-activation) names a version before 5.5, until `activate_features` removes that key

Keep analytics history in the node's own store, and answer `get_analytics`, `list_metrics` and `describe_metric` from it (see [Analytics history](./operations.md#analytics-history)). The store sits in the storage directory as `` `analytics`/history ``, holds only this node's history, is not replicated and is not part of database backups. It keeps one wide record per [finest window](#analyticshistoryfinestperiod) (5 seconds, for an hour, by default), rolls those up into one record per aggregation period (tier 1), and rolls each tier up into the next coarser one ([`analytics.historyTiers`](#analyticshistorytiers)), keeping histograms rather than percentiles so rolled-up percentiles stay accurate.

Whether history is on:

- **Set to `true` or `false`**, the setting decides, whatever `rollbackVersion` says. Restart Harper after changing it. If the running process reads its configuration again before that, as it does when a component is deployed, the change applies from the next aggregation.
- **Not set**, history is on. A node upgraded in place moves to the store at its first start on v5.5.0, so a rollback to 5.4 after that has no analytics for the time spent on v5.5.0. To keep that time readable by 5.4, set `rollbackVersion: '5.4'` before you upgrade: the node then keeps writing `hdb_analytics` until you run [`activate_features`](../configuration/upgrades.md#feature-activation), which takes effect without a restart (the next aggregation goes to the store). [`get_status`](../configuration/upgrades.md#checking-what-is-held) lists the feature as `analyticsHistory`.
- **History is off in any case** while [`analytics.replicate`](#analyticsreplicate) is `true` (the table then holds every node's rows and stays the source, and is written as before), and none is written while `analytics.aggregatePeriod` stores nothing or the node is in read-only mode (the read operations still read a store that holds history). `get_status` shows what `rollbackVersion` and the configuration decide, not whether the store is in use, so it can report the feature as enabled while one of these keeps the store out of use.

While history is on, the store is the only place an aggregation period is kept:

- **`hdb_analytics` gets no new rows.** The rows already in it stay, answer the time before the store's first record, and expire as before (after a year by default). Anything that reads the table directly sees nothing newer. See [Reading `hdb_analytics` directly](#reading-hdb_analytics-directly).
- **A period the store does not take is not stored.** That is a period whose write to the store fails, or one that ends while a store that holds history, or may hold it, cannot be opened (the open is tried again at each period, and logged). It is not written to the table instead. While Harper has no permission to write the store's directory, or the disk is full, each period is lost with a warning, and recording resumes without a restart once it can write again. If permission is lost, or the disk reports an error, during a write or flush, recording may resume only after a restart.
- **A metric the store cannot encode is left out of that period,** with a warning that names it (up to five metrics a period), and the period's other metrics are stored. Examples are a metric name over about 4,000 bytes and a `BigInt` value or label beyond 64 bits.
- **A store that cannot be opened, and in which Harper finds no stored history,** leaves analytics on `hdb_analytics`, written and read as with history off, for as long as that Harper process runs. Harper looks for a tier's log files under the store's `transaction_logs` directory, so a store restored without that directory counts as having none, and one whose directory it cannot read counts as having some. Harper logs one warning, which names the store's path and the error. Each later start with history on looks and tries again.
- **Turning history off** (`analytics.history: false`, or `rollbackVersion: '5.4'` set on a node that already has history) sends the read operations back to `hdb_analytics`, which has no rows for the time history was on, so that time reads as empty. The store is kept on disk: with history back on, that time is read again, as far as each tier's retention reaches, and the time history was off after the store's first record is a gap.
- **Going back to 5.4** has the same effect, with or without `rollbackVersion` set after history was on: 5.4 writes and reads `hdb_analytics`, shows no analytics for the time history was on, and leaves the store's directory alone.
- **Backups.** The store is not in a database backup, so a node restored from one, or a replacement node, has no analytics for the time history was on.
- **Stopping.** A clean stop (`harper stop`, or `SIGTERM` to the main process) stores every report the main thread received before the store closes, the window that was still open included, and each worker's last report. A `harper restart` stores what the main thread had received, without the workers' last reports, and waits at most 5 seconds for it. A process that is killed (`SIGKILL`, a crash) loses the reports of the open window and of one a cycle had not stored yet: up to about one finest window and one report interval while the main thread keeps up (measured: 0.8 and 3.5 seconds of requests, at 5-second windows); a cycle held up, by a slow storage probe for one, holds the windows that end meanwhile in memory until it finishes. A power loss can also lose what was stored since the last sync to disk, which runs once per aggregation period. After a restart within the finest tier's retention, tier 1's record of the period that was running holds both processes' windows; after a longer downtime, the windows the stopped process stored for that period have expired before they were rolled up, so tier 1 lacks that part of one period.
- **Disk.** On the default tiers the coarser tiers take about 90 MB a year at 76 series per aggregation period, and about 830 MB at 764, in a measurement where an eighth of the series are latency series whose values spread over three decades. The finest tier writes about 2.4 MB an hour at 76 series and 34 MB at 764; a log file is deleted at the hourly purge once its newest record is past the retention, so up to about two hours of it are on disk at the default one-hour retention.

#### Reading `hdb_analytics` directly

A query against the table (`search_by_conditions`, SQL, a REST or resource read) and the external [Prometheus exporter](https://github.com/HarperFast/prometheus-exporter), which reads the table, get no new rows from a node with history on. After a plain upgrade to v5.5.0 they still succeed: they return the rows from before the upgrade, until those expire, and nothing newer. Before you upgrade a node to v5.5.0 (or, with `rollbackVersion` set, before you run `activate_features`), and before you put a new v5.5.0 install behind an existing dashboard, do one of these:

- Read with [`get_analytics`](./operations.md#get_analytics), which reads the table and the store. Depending on how far back `start_time` is, the store answers with [rolled-up rows](./operations.md#analytics-history). It needs permission for that operation.
- Set `analytics.history: false`, which keeps the table written. 5.4 ignores the setting, so you can add it before the upgrade.
- Scrape Harper's own metrics endpoint, `/metrics`, in place of the exporter. 5.4 does not have it: keep the table written across the upgrade, with `analytics.history: false` or `rollbackVersion: '5.4'`, until the scrape has moved.

### `analytics.historyFinestPeriod`

<VersionBadge version="v5.5.0" />

Type: `integer` (seconds)

Default: `5`

The window length of the finest history tier, which holds one record per window: what every thread reported in it, one row per series. `get_analytics` reads it only for a `bucket_ms` shorter than the aggregation period (`5000` returns the windows themselves); every other read returns whole aggregation periods. Tier 1 is rolled up from it, so a tier-1 row holds what it would hold without it: counts and totals are added up, histograms merged, a mean is weighted by the samples behind it, and a gauge (a per-thread snapshot such as `memory`) is the mean of its windows and a peak their largest. A summed gauge counts, in each window, the threads that reported in it, so a worker that is silent for part of a period weighs less in that period's row than in a row folded from its reports directly. The window must divide [`analytics.aggregatePeriod`](#analyticsaggregateperiod) into whole windows, and be at least `1`; Harper refuses to start with another value and says which. A window as long as the period, or the default where 5 seconds does not divide the period (a 7-second period), leaves no finest tier: tier 1 then takes one record per aggregation period directly. Shorter windows cost more main-thread time and disk: measured with 4 workers at 10,000 requests a second, 5-second windows add about 0.6 ms of main-thread time a second at 76 series and 3.5 ms at 764. The setting is read when the store opens, so a change takes effect at the next restart, and starts the finest tier empty: its windows of the old length are not read while the setting differs, so until it fills, a `bucket_ms` shorter than the period gets tier 1's rows, one per aggregation period, for the time before the change that tier 1 still keeps. Tier 1 holds that time, except the windows the period running at the change had before the restart.

### `analytics.historyFinestRetention`

<VersionBadge version="v5.5.0" />

Type: duration (`'1h'`, `'90m'`) or `number` (seconds)

Default: `'1h'`, or twice `analytics.aggregatePeriod` if that is longer

How long the finest tier keeps its records. It must be at least twice `analytics.aggregatePeriod`, so a period's windows are still there when the period is rolled up into tier 1; Harper refuses to start with less. Records expire by age alone.

### `analytics.historyTiers`

<VersionBadge version="v5.5.0" />

Type: `array`

Default: `[{ retention: '48h' }, { period: 600, retention: '30d' }, { period: 3600, retention: '365d' }]`

Retention of the three history tiers above the [finest one](#analyticshistoryfinestperiod), and the bucket length of tiers 2 and 3 in seconds. Tier 1 holds one record per aggregation period, rolled up from the finest tier when there is one, and takes no `period`; tier 3's `period` must be a larger whole multiple of tier 2's, and tiers 1 and 2 must each keep at least twice the next tier's `period`. Choose a tier-2 `period` that is a multiple of `aggregatePeriod`: otherwise a `bucket_ms` shorter than `aggregatePeriod` can count one period twice where the finest tier's reach ends. A tier's records expire by age alone, whether or not they were rolled up, so its disk use stays within its retention. A node that was down longer than a tier's retention loses the part of one coarser bucket that tier had not rolled up yet (at most 10 minutes of tier-1 records, on the default tiers), and a tier whose rollup keeps failing for longer than its retention loses the records that were not rolled up; each failure is logged as a warning. `retention` is a duration (`'30d'`, `'12h'`) or a number of seconds. Changing a tier's `period` starts that tier empty; until it fills, a read that would use it reads the finer tiers, and before what they hold, the coarser one. Raising a tier's `retention` does not bring back what had expired; a coarser tier answers that time until the tier has filled. In both cases there must be a coarser tier that holds the time, and with `bucket_ms` its buckets must be no longer than `bucket_ms`. The records a tier held at its old `period` are not read, but they stay on disk until they pass the retention that tier had. If you set the old `period` back on the same tier before then, those within the `retention` you set with it are read again. The setting is read when the store opens, so a change takes effect at the next restart. While history is in use, these retentions bound what is kept, and `analytics.aggregateRetentionMs` applies only to the rows `hdb_analytics` still holds.

```yaml
analytics:
  history: true
  historyTiers:
    - retention: 72h
    - period: 300
      retention: 14d
    - period: 3600
      retention: 180d
```

### `analytics.profiling`

<VersionBadge type="changed" version="v5.4.0" />

Type: `boolean`

Default: `true`

Harper Pro only. Runs the CPU profiler that records the `cpu-usage` metric, attributing CPU time to Harper code, application code, hot functions, and child processes. The profiler samples only in a window of one `aggregatePeriod` before each capture and marks the `utilization` samples it affects with `profiler-sampling`; see [`utilization` and the CPU profiler](#utilization-and-the-cpu-profiler). Set to `false` to never start it.

### `analytics.fullText`

<VersionBadge version="v5.4.0" /> <EngineBadge engines="RocksDB" />

Type: `object`

Default: omitted; operator collection is disabled

Enable and tune optional full-text collection with the [`analytics.fullText` options](../configuration/options.md#analyticsfulltext). Defaults are implied; the block is absent from the shipped default configuration. Changes apply dynamically without reopening indexes. Removing the configuration file reapplies `HARPER_DEFAULT_CONFIG`, `HARPER_CONFIG` and `HARPER_SET_CONFIG` overlays to an empty file, so collection requested only by that file stops; one of those overlays can keep it enabled.

### `analytics.logging`

Type: `object`

Per-subsystem logging override for the analytics writer. See [Logging Configuration — `analytics.logging`](../logging/configuration.md#analyticslogging).

## Related

- [Analytics Operations](./operations)
- [HTTP API](../http/api.md)
- [Logging Configuration](../logging/configuration.md)
- [Configuration Overview](../configuration/overview.md)
