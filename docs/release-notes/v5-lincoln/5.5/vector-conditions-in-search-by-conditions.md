---
section: 'Models'
---

### Vector Thresholds in search_by_conditions

`search_by_conditions` now filters by vector distance: a `less_than` or `less_than_equal` condition on an HNSW attribute keeps its `target`, `distance`, `ef` and `filterExpansion`, which the operation used to drop. A request with no `conditions` is now a 400 rather than a server error. The MCP `search_by_conditions` tool advertises these fields. See [Filtering by Distance Threshold](/reference/v5/database/schema#filtering-by-distance-threshold) ([harper#1826](https://github.com/HarperFast/harper/issues/1826)).
