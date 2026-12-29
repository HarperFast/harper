---
section: Querying
---

### A Vector Query's Own `ef` and `filterExpansion` Have a Ceiling

A vector sort or threshold's own `ef` is now held to 4,096, the ceiling a large `limit` already had, or to the index's `efConstructionSearch` (or `efConstruction`) if that is higher. A query's own `filterExpansion` buys at most 98,304 filtered-traversal visits, or what the index's own `filterExpansion` spends at that `ef` if that is more. This applies to REST, `search()` and `search_by_conditions` alike. To search deeper, set `efConstructionSearch` or `filterExpansion` on the index. See [Tuning Filtered Traversal](/reference/v5/database/schema#tuning-filtered-traversal) ([harper#1826](https://github.com/HarperFast/harper/issues/1826)).
