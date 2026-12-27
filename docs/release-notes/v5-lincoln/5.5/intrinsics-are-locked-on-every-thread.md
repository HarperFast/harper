---
section: 'Security'
---

### Intrinsics Are Locked on Every Thread That Executes Requests

`applications.lockdown` now applies to every thread that executes requests, including when no component has JavaScript, unless it is `none`: HTTP and replication workers, the main thread, and job threads. The configured mode and the default are unchanged, and components can still extend the intrinsics while they load under the after-load modes.

Under the after-load modes, a plugin that sets `runOnMainThread: true` and extends an intrinsic while it loads now needs a full Harper restart after it is deployed. An operation that a component registers with `server.registerOperation()` becomes callable once its worker has finished loading, not while it is still loading. An instance that keeps `freeze-after-load` from an earlier install now also pays that mode's decoding cost on threads that load no JavaScript; `seal-after-load` avoids it. See [Intrinsic Lockdown](/reference/v5/components/module-loading#intrinsic-lockdown).
