---
section: 'Analytics'
---

### `recordAnalytics` ignores numbers that are not finite

[`server.recordAnalytics()`](/reference/v5/http/api#serverrecordanalyticsvalue-metric-path-method-type) now ignores `NaN`, infinities and numbers past the 32-bit float range (about 3.4 × 10³⁸). Before, one such value made the mean of its whole aggregation period `NaN` or infinite.
