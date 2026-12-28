---
section: Bug Fixes
---

### A Signed-Out Session Stays Signed Out

A request that called `request.session.update()` with a copy of the session it had loaded signed its user in again if another request had signed that user out in the meantime. The update now stores the other values without the user. If both are stored at the same moment, the sign-out stays. In a cluster, a node that receives the sign-out hours late, and has kept saving that session, can still sign the user in again.

`request.session.user` now names the user that the last update stored, so `{ ...request.session }` no longer signs in a user whom an earlier update of the same request signed out.
