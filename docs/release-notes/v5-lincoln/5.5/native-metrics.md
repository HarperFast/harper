---
section: 'Analytics'
---

### Scrape Harper metrics with Prometheus

The operations server now serves [`GET /metrics`](/reference/v5/analytics/overview#scraping-metrics) in OpenMetrics 1.0 or Prometheus text format. Use the same permissions as `get_analytics`. Counters include complete reports received after the first scrape and survive worker restarts. Distribution buckets are approximate. Grouped full-text gauges can miss peaks or retain a reading after an index closes. No history store is required. To scrape without Harper credentials, set [`analytics.metricsPort`](/reference/v5/analytics/overview#scraping-without-credentials) to open a metrics-only listener, bound to `127.0.0.1` unless `analytics.metricsHost` says otherwise; anyone who can reach that port can read the metrics. See [harper#1636](https://github.com/HarperFast/harper/issues/1636).
