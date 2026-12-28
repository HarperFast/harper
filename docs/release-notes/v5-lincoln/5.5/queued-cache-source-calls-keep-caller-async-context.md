---
section: Bug Fixes
---

When cache misses on a `sourcedFrom` table overlap, each queued source call now runs in its own request's async context. Before, a queued call ran in the context of the earlier call that started draining the queue: `getContext().requestContext` (including its `user`) could belong to another request, and a write made in the source without an explicit `context` could join another fill's transaction and be lost if that fill failed.
