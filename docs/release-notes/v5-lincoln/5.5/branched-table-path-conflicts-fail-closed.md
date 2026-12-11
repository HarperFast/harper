---
section: 'REST'
---

### Conflicting Table Exports Across Branched Stores Fail Closed

Two non-isolated applications that export the same table path (static or parameterised) from different stores — such as the base database and a [`branchedDatabases`](/reference/v5/components/applications#branched-databases) fork, or two separate forks — now fail closed with HTTP `500` (`Conflicting paths for <path>`) across all protocols instead of silently overwriting each other's route. The same `500` conflict also fires inside a single non-isolated branched application if a JS resource extends the bare `tables` or `databases` global (which points to the base store under `vm-current-context`) at the same path as its branched schema `@export`. An installed conflict or error resource also stays in place rather than being cleared by a later plain resource registration unless forced.

Because `urlPath` and `host` mounts share one export registry in the shared worker pool, pair `branchedDatabases` with `isolated: true` (or use distinct export paths) when running a branched copy alongside the base application, and import `tables` or `databases` from `harper` in JS resources.
