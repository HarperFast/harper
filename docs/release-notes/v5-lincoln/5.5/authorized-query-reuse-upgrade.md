---
section: 'Upgrade Notes'
order: 20
---

Authorized server-side calls now copy caller-owned query objects, including writes that request authorization. Helper-bearing query classes must provide a synchronous `[CLONE_QUERY]()` factory that returns a fresh equivalent instance; unhooked helpers are rejected. Factories reproduce current helper and callback restrictions. Admission controls must be writable, and selection setters must preserve metadata. Data-only getters retain structural copying. Copying adds work at each admission; benchmark hot delegated queries and wide relationship selections with your workload.

Authorization requested through `context.authorize` leaves the caller's `checkPermission` armed. Trusted code that intentionally skips later checks must explicitly clear it. Changed predicates need fresh iterator identities; resetting the same iterator replays its first snapshot. See [Delegated reads and query reuse](/reference/v5/resources/resource-api#checkpermission).
