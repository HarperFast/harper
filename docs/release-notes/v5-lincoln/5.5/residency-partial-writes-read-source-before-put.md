---
section: Bug Fixes
---

Partial updates (`PATCH`, `patch()`, and tracked `update()`/`save()`) that fall back to `source.put` on a write-through caching table or entry with a residency (`@sharded`, `setResidency`, `setResidencyById`, database or request `replicateTo`, or an entry carrying a residency) now read a fresh, non-storing copy from `source.get` before merging and calling `source.put`. Before, a partial update against an uncached, partial, stub, or expired local entry could send a truncated or stale record to `source.put` and remove untouched fields at the source. Each residency-backed put-only partial update now makes an additional `source.get` call (including warm writes on `replicateTo` databases), fails before writing if `source.get` fails, and returns `504` with `Cache-Control: only-if-cached` without contacting the source. See [Write-through caching](/reference/v5/resources/resource-api#write-through-caching).
