---
section: 'Security'
---

### Harper Pro Seals Intrinsics by Default

A new Harper Pro install now sets `applications.lockdown` to `seal-after-load`, the default core Harper has used since v5.4.0. Harper Pro v5.0.2 through v5.4 installed `freeze-after-load`. Sealing still blocks adding properties to the JavaScript intrinsics, and it avoids the slow array stores that freezing causes on Node.js. It leaves existing properties writable, so code can replace an existing prototype method; `freeze-after-load` blocks that on every locked prototype except `Function.prototype`. Sealing also covers `Function.prototype`, which freezing leaves extensible, so code that adds a property to it after components load now fails.

An upgrade keeps the value already in `harper-config.yaml`. A node cloned from a leader takes the leader's value, if the leader's configuration has one, unless it sets its own. Before cloning a node that runs v5.0.1 through v5.3 from a leader that uses a seal mode, set `freeze-after-load` on that node, because those releases treat the seal modes as `freeze`. See [Intrinsic Lockdown](/reference/v5/components/module-loading#intrinsic-lockdown).
