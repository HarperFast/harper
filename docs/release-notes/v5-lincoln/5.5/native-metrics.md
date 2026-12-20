---
section: 'Analytics'
---

### Scrape Harper metrics with Prometheus

The operations server now serves [`GET /metrics`](/reference/v5/analytics/overview#scraping-metrics) in OpenMetrics 1.0 or Prometheus text format. Use the same permissions as `get_analytics`. Counters include complete reports received after the first scrape and survive worker restarts. Distribution buckets are approximate. Grouped full-text gauges can miss peaks or retain a reading after an index closes. No history store is required. See [harper#1636](https://github.com/HarperFast/harper/issues/1636).
