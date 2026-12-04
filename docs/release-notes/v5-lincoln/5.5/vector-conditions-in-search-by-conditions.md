---
section: 'Models'
---

### Vector Thresholds in search_by_conditions, and by Text

`search_by_conditions` now filters by vector distance: a `less_than` or `less_than_equal` condition on an HNSW attribute keeps its `target`, `distance`, `ef` and `filterExpansion`, which the operation used to drop. Before, the vector index refused the `less_than` and `less_than_equal` spellings from every caller, and a request with no `conditions` failed with a server error instead of a 400. A threshold condition on an `@embed` attribute can also take `text` in place of `target`, in `search_by_conditions`, REST and `search()`: `{ attribute: 'embedding', comparator: 'lt', value: 0.3, text: 'what is harper?' }`. Harper embeds it with the attribute's model as a query, together with any sort text, and a failure is the response's status, as for a sort by text. The MCP `search_by_conditions` tool advertises these fields. See [Filtering by Distance Threshold](/reference/v5/database/schema#filtering-by-distance-threshold) and [Searching by Text](/reference/v5/database/schema#searching-by-text) ([harper#1826](https://github.com/HarperFast/harper/issues/1826)).
