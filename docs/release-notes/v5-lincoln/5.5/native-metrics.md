---
section: 'Analytics'
---

### Scrape Harper metrics with Prometheus

The operations server now serves [`GET /metrics`](/reference/v5/analytics/overview#scraping-metrics) in OpenMetrics 1.0 or Prometheus text format. Use the same permissions as `get_analytics`. Counters start on the first scrape and survive worker restarts. Distribution buckets are approximate. No history store is required. See [harper#1636](https://github.com/HarperFast/harper/issues/1636).
