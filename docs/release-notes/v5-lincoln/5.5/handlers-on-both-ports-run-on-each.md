---
section: Bug Fixes
---

### A Handler Given Both a Port and a Secure Port Runs on Each

A handler registered with [`server.http()`, `server.upgrade()` or `server.ws()`](/reference/v5/http/api) given both `port` and `securePort` now runs once on each. Before, it ran twice on `port` and not at all on `securePort`.
