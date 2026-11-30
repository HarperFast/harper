---
section: REST
---

### Reuse Queries Across Authorized Calls

Authorization now works on a copy of a caller-supplied query and its named relationship selectors, so one application template can serve different users without keeping a previous user's narrowed projection. A delegate may forward an admitted query or a spread copy for another permission check; that call uses the receiving user and cannot widen the supplied selection, including omitted enumerable relationships. Start from the original template when a new caller needs its full projection.

Ordinary methods on a copied query keep copy-local writes. Private fields are not cloned: read them through a getter and write admission restrictions on the copied target. Getters, explicitly bound helpers and arrow functions retain source semantics. Changed predicates need fresh iterator identities. Authorization requested through `context.authorize` leaves `checkPermission` armed until trusted code explicitly clears it.

See [Delegated reads and query reuse](/reference/v5/resources/resource-api#checkpermission) ([harper#3651](https://github.com/HarperFast/harper/pull/3651)).
