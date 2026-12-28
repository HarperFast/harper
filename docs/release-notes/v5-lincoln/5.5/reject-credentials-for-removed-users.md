---
section: Security
---

### Operation tokens and session cookies require an active user

After you drop a user, Harper returns HTTP 401 for their [operation tokens](/reference/v5/security/jwt-authentication), even before the tokens expire. Their session cookies stop identifying them too: the built-in session lookup requires an active stored user. Applications that establish sessions for external identities can supply those principals through `server.getUser`.

A request that carries the session cookie of a dropped or deactivated user is handled as an anonymous request, and local trust (`authentication.authorizeLocal`) does not apply to it. Protected Operations API routes and operations answer 401. Application routes that require a user do too, or redirect a browser to the login page when the `login` component is enabled. A WebSocket connection is closed after the handshake with close code 3000. A Resource that allows anonymous access answers as it does for any anonymous request.

Sign-in keeps working with that cookie attached. The Operations API `login`, the built-in `login` component, and a Resource that calls [`context.login`](/reference/v5/resources/resource-api#session-and-login-from-a-resource) verify the new credentials, issue a new session ID, and remove the old session. `login` now returns after the session is stored.

Recreating the same username can make an unexpired token usable again. The same applies to a session cookie, unless a later sign-in with it removed the old session. The old session can still remain when:

- a request that was already running saves its own copy of the session,
- the application had already saved session data for that browser without signing it in, or
- another node with a faster clock wrote the session last.

With `logging.auditAuthEvents.logFailed`, a cookie that keeps arriving after its user is gone is logged about once per worker in each `authentication.cacheTTL` period, not once per request. Authentication audit events omit session IDs, which are credentials. [#4124](https://github.com/HarperFast/harper/issues/4124)
