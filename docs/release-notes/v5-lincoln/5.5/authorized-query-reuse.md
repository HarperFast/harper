---
section: REST
---

### Reuse Queries Across Authorized Calls

Authorization now works on a copy of a caller-supplied query and its named relationship selectors, so one application template can serve different users without keeping a previous user's narrowed projection. A delegate may forward an admitted query or a spread copy for another permission check; that call uses the receiving user and cannot widen the supplied selection, including omitted enumerable relationships. Start from the original template when a new caller needs its full projection.

Helper-bearing queries now provide a synchronous `[CLONE_QUERY]()` factory, imported from `harper`, that constructs a fresh extensible equivalent instance with correctly bound helpers and independent application state. Missing hooks or unsupported factory result shapes are rejected. Data-only queries and read-only private-state getters retain structural copying. Mutable condition entries and query containers are isolated; arbitrary application values are not deep-cloned. Class filter callbacks and non-array iterable predicates are reconstructed by the factory, and computed array-valued getters stay live. Writable admission controls and setters for iterable conditions are required. Selection setters must preserve elements and all metadata, including symbols; spreading a selection is rejected. Writable accessors must support clearing with `undefined`. Framework writes are validated before execution. Harper preserves public query controls and admitted selection ceilings on factory results. Changed predicates need fresh iterator identities. Authorization requested through `context.authorize` leaves `checkPermission` armed until trusted code explicitly clears it.

See [Delegated reads and query reuse](/reference/v5/resources/resource-api#checkpermission) ([harper#3651](https://github.com/HarperFast/harper/pull/3651)).
