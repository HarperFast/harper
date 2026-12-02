---
section: Full-Text Search
---

### Report coverage errors without waiting for scoring initialization

Full-text queries using `boost` or `should` now follow the same initialization path as ordinary full-text queries. A non-waiting query with unknown index coverage returns a retryable lag error immediately, while reader initialization proceeds in the background. Reader acquisition retains its 30-second bound and cancellation handling. Closed indexes reject even zero-result queries rather than returning an empty result.

**Upgrade impact:** the separate scoring-capability timeout and `FULL_TEXT_INITIALIZATION_TIMEOUT` code are no longer emitted. Clients should handle the existing coverage-lag response and generic reader-acquisition HTTP 503 response, rather than retrying only that code. See [query freshness and waiting](/reference/v5/full-text-search/querying#freshness-controls).
