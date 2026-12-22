---
section: 'Analytics'
---

### Scrape Harper metrics with Prometheus

The operations server now serves [`GET /metrics`](/reference/v5/analytics/overview#scraping-metrics) in OpenMetrics 1.0 or Prometheus text format. Use the same permissions as `get_analytics`. Counters include each report received after the first scrape, apart from samples skipped as invalid or past the series limits, and survive worker restarts. Histogram bucket counts are exact. Grouped full-text gauges can miss peaks or retain a reading after an index closes. No history store is required. Values are in base units: a family with a known unit ends in `_seconds`, `_bytes` or `_ratio`, and times recorded in milliseconds are written as seconds. HTTP responses are one `harper_response_total` family with a `status` label. Components can name a custom metric's labels, unit and help text with [`server.describeAnalytics()`](/reference/v5/analytics/overview#declaring-a-metric). To scrape without Harper credentials, set [`analytics.metricsPort`](/reference/v5/analytics/overview#scraping-without-credentials) to open a metrics-only listener, bound to `127.0.0.1` unless `analytics.metricsHost` says otherwise; anyone who can reach that port can read the metrics. See [harper#1636](https://github.com/HarperFast/harper/issues/1636).
