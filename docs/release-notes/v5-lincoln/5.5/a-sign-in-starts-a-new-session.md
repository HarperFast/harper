---
section: Upgrade Notes
---

### Each Sign-In Starts a New Session

Signing in starts a new [session](/reference/v5/security/configuration#enablesessions) with a new cookie and ends the one the browser had before, instead of continuing it. This covers the `login` operation, `request.login()`, and a `request.session.update()` that sets another `user`, as OAuth components do.

- Browsers need no change, except where one page signs in to separate Harper servers on the same host, such as two local instances on different ports. Signing in to one now signs the page out of the other. The [configuration reference](/reference/v5/security/configuration#enablesessions) says what to do there.
- A client that stores the session cookie itself has to use the one from its latest sign-in, because the earlier one stops working.
- A response waits for each `request.login()` and `request.session.update()` that its handler started without awaiting it, so that it brings the cookie of the session that is stored.
- `request.login()` signs in only the connection over a WebSocket, or once an event stream or another streamed response has started, because the new cookie can no longer be sent. A `request.session.update()` that sets another `user` fails there. Use an HTTP request to sign in the browser.
- `request.session.id` changes at a sign-in, and `request.session` then holds only what the sign-in stored. Code that keeps data such as a basket in the session, or under its id, has to read it before the sign-in and store it again afterwards.
- A response that sets cookies of its own keeps them when it also sets the session cookie.
- A response that signs someone in gets `Cache-Control: private` beside its own `Cache-Control`, because it brings the new cookie.
- Harper adds the session cookie, `X-Hdb-Session` and its `Access-Control-Expose-Headers` when it sends the answer. Middleware that runs before `authentication` no longer finds them on the response that `next()` returns.
