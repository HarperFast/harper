---
section: 'Analytics'
---

### `recordAnalytics` ignores numbers that are not finite

[`server.recordAnalytics()`](/reference/v5/http/api#serverrecordanalyticsvalue-metric-path-method-type) now ignores `NaN`, infinities and numbers past the 32-bit float range (about 3.4 × 10³⁸). Before, `NaN` or an infinity made the mean of its whole aggregation period `NaN` or infinite, and a finite number past that range counted in the mean but in no percentile.
