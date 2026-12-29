---
id: configuration
title: Authentication Configuration
sidebar_position: 20
sidebar_label: 'Configuration'
---

<!-- Source: versioned_docs/version-4.7/deployments/configuration.md (authentication section, primary) -->

Harper's authentication system is configured via the top-level `authentication` section of `harper-config.yaml`.

```yaml
authentication:
  authorizeLocal: true
  cacheTTL: 30000
  enableSessions: true
  operationTokenTimeout: 1d
  refreshTokenTimeout: 30d
  hashFunction: sha256
```

## Options

### `authorizeLocal`

_Type: boolean — Default: `false`; `harper install` writes `true` in dev mode and `false` in prod mode, and `harper dev` turns it on when the setting is absent_

Automatically authorizes requests from a loopback IP address (such as `127.0.0.1` or `::1`) as a super user, without requiring credentials. This also applies to raw-TCP MQTT connections from loopback when no credentials are supplied. Disable this for any Harper server that may be accessed by untrusted users from the same instance — for example, when using a local proxy or for general server hardening.

Three things to know before relying on either setting:

- **It is read once at startup.** Changing it does not affect a running instance; restart Harper for the new value to take effect.
- **A same-host reverse proxy makes remote traffic look local.** If a proxy on the Harper node forwards to Harper, requests arrive from `127.0.0.1` however remote the original client was, so leaving this enabled can authorize those clients as superuser. Choosing a non-loopback target URL does not avoid this. The [header checks below](#which-loopback-requests-are-covered) refuse them only if the proxy passes on a `Host` or an `Origin` that names another host, so do not rely on them.
- **It does not gate the operations API domain socket.** A connection arriving on that socket is authorized as superuser regardless of this setting, which is what lets local `harper` CLI commands work without credentials. Disabling this option therefore does not protect a proxy whose upstream is the socket — do not expose the socket through a proxy, and treat filesystem permissions on it as the access control.

For why this matters to a CI pipeline whose token has expired, see [Token credentials for CI/CD](../cli/authentication.md#token-credentials-for-cicd).

#### Which loopback requests are covered

<VersionBadge type="changed" version="v5.5.0" />

An HTTP or WebSocket request from a loopback address, which is `127.0.0.x` or `::1`, is authorized automatically only when its headers are consistent with it being sent from this machine:

- `Host`, or `:authority` in HTTP/2, names loopback when present: `localhost`, a name ending in `.localhost`, `127.x.x.x` or `[::1]`, on any port.
- `Origin`, when present, is an `http` or `https` origin on one of those hosts, on any port. A frontend dev server on `http://localhost:5173` can call Harper without credentials. `Origin: null` is accepted only together with `Sec-Fetch-Site: same-origin`, as sent by a form on a page with a `no-referrer` policy to its own server.
- Without an `Origin`, `Sec-Fetch-Site`, when present, is `same-origin`, `same-site` or `none`, unless the browser is following a link to a page. Browsers treat `localhost` and `127.0.0.1` as different sites, so a page that loads images, scripts or frames from Harper needs to use the same host name for both.

Clients that are not browsers, such as `curl` and scripts, normally send only `Host`, so they are covered when they connect to a loopback name.

Any other request is treated like one from a remote client: it can use public endpoints, and needs credentials for the rest. That includes a request that reaches a local Harper through any other name or address, such as `0.0.0.0`, the machine's own host name, a name in your hosts file, an application's configured `host`, `host.docker.internal`, or a tunnel that keeps its public host name. Send credentials with it, or use `localhost` or a name ending in `.localhost` instead. Harper logs a warning naming the header, once for each header and thread.

The check goes by host names, so it covers every page served from `localhost`, including those of other local programs. Set `authorizeLocal` to `false` if this machine serves pages that you do not trust, or while it is on a network that you do not trust.

#### Local request identity

<VersionBadge type="changed" version="v5.4.0" />

Requests trusted by `authorizeLocal` or the operations API domain socket run as a built-in super user named `local`, with no record in `system.hdb_user`. Previously, they ran as the first stored user whose role was named `super_user`. Local socket and CLI access now work even when no users exist or the administrator's role has another name. Explicit credentials still authenticate as the supplied user.

For these requests, `user_info` returns `username: "local"`, and audit-log entries, job owners, and other user attribution read `local`. [Creating authentication tokens](../operations-api/operations.md#create_authentication_tokens) selects a stored user instead.

Local trust is never saved as session authentication: a cookie created during a locally trusted request does not authenticate anyone when used from elsewhere. Logging in with real credentials over a local connection still creates a normal session for that user.

#### Metrics listener

<VersionBadge version="v5.5.0" />

Setting [`analytics.metricsPort`](../analytics/overview.md#scraping-without-credentials) opens a listener that serves `GET /metrics` to anyone who can connect, by design. It reads no credentials, attaches no user and is not gated by `authorizeLocal`; disabling `authorizeLocal` does not protect it. It serves only metrics, but those include path, method and type labels that name your databases, tables, resources and operations. `analytics.metricsHost` defaults to `127.0.0.1`. Bind it to an address only your collector can reach, and never publish the port, forward it through a proxy, or bind it to a public interface.

### `cacheTTL`

_Type: number — Default: `30000`_

How long (in milliseconds) an authentication result — a particular `Authorization` header or token — can be cached. Increasing this improves performance at the cost of slower revocation.

### `enableSessions`

_Type: boolean — Default: `true`_

<VersionBadge version="v4.2.0" /> <VersionBadge type="changed" version="v5.5.0" />

Enables cookie-based sessions to maintain an authenticated session across requests. This is the preferred authentication mechanism for web browsers: cookies hold the token securely without exposing it to JavaScript, reducing XSS vulnerability risk.

Each host and port has a session of its own. The cookie is named after the host and port in the request's `Origin`, or in its `Host` when the browser sends no `Origin`, for example `localhost%3A9925-hdb-session`. A request uses only the session with that name, so a page on another host or port signs in separately. If a browser sends several cookies of that name, Harper looks up the first eight. The scheme is not part of the name, so `http://app.example` and `https://app.example` use the same cookie. One that was set over `https` is not sent over `http`.

Each sign-in starts a new session with a new cookie, and ends the session the browser had before. A sign-in is the `login` operation, `request.login()`, or a `request.session.update()` that sets a `user` other than the session's. Other updates and signing out keep the cookie. After a sign-in, `request.session` holds only what the sign-in stored: to keep a basket, for example, read it before `request.login()` and store it afterwards with `request.session.update({ ...request.session, basket })`. If several people use one Harper user, call `request.session.update({ user: null })` before `request.session.update({ user })`, so that the sign-in starts a new session. `request.login()` always starts one. Under Bun, the `login` and `logout` operations fail, so have a component call `request.login()` and `request.session.update({ user: null })`.

Start a browser sign-in before the handler returns a streamed response. With a Node.js Blob of unknown size, Harper prepares the session headers before Node.js sends them. A response that sends a new sign-in cookie also gets `Cache-Control: private`, because it is for that browser only. A response waits for each `request.login()` and `request.session.update()` that is still running when its handler returns or throws. If one of them fails, the response goes out all the same, and the failure is logged. It does not wait for one that middleware before `authentication` starts after `next()`, so await it there. `request.session` names the new user only once the sign-in is stored, so also await it before you copy `request.session` into another update. On Node.js and Bun, a static file is sent without the cookie, and so is an answer that a handler writes to `_nodeResponse` itself. After a sign-in, return a redirect instead, such as `{ status: 302, headers: { Location: '/app' } }`. Over a WebSocket, or once an event stream or another streamed response has started, `request.login()` signs in only that connection, and an update that sets another `user` fails.

A browser sends the cookie to every port of the host that set it, and to every host that `authentication.cookie.domains` covers. If one page signs in to separate Harper servers among them, or to servers behind one address, they need the same sessions, which replicate with the `system` database. Without that, signing in to one server signs the page out of the others: use a [token](./jwt-authentication.md) for each server, or have the load balancer keep each browser on one node.

`Origin: null` together with `Sec-Fetch-Site: same-origin`, which a form on a page with a `no-referrer` policy sends, counts as no `Origin`. Any other request with `Origin: null` cannot use a session, because it does not say which site it comes from. The `login` and `logout` operations, `request.login()` and `request.session.update()` fail for it with status `403`. Browsers send such requests from:

- Local HTML files, sandboxed frames, and workers started from a `data:` URL. Use a [token](./jwt-authentication.md) or [Basic credentials](./basic-authentication.md) there. A `WebSocket` or an `EventSource` cannot send either, so serve a page that needs one from a web server.
- Pages whose request reaches Harper through a redirect by another origin than their own. The browser drops the `Authorization` header as well, so call Harper's own address instead.
- Forms on a plain `http` site other than `localhost`, if the page has a `no-referrer` policy, because browsers do not send `Sec-Fetch-Site` there. Serve the site over `https`, or give the page the policy `strict-origin`.
- Forms on a page from another host or port than Harper's, if it has a `no-referrer` or `same-origin` policy. Give your own pages the policy `strict-origin`. A page that you do not control can send such a form as well, for example a payment provider's, so catch the error in a handler that only keeps data for its visitors.

See [Local request identity](#local-request-identity) for why transport trust does not authenticate a session.

### `operationTokenTimeout`

_Type: string — Default: `1d`_

How long a JWT operation token remains valid before expiring. Accepts [`jsonwebtoken`-compatible](https://github.com/auth0/node-jsonwebtoken#token-expiration-exp-claim) duration strings (e.g., `1d`, `12h`, `60m`). See [JWT Authentication](./jwt-authentication.md).

### `refreshTokenTimeout`

_Type: string — Default: `30d`_

How long a JWT refresh token remains valid before expiring. Accepts [`jsonwebtoken`-compatible](https://github.com/auth0/node-jsonwebtoken#token-expiration-exp-claim) duration strings. See [JWT Authentication](./jwt-authentication.md).

### `hashFunction`

_Type: string — Default: `sha256`_

<VersionBadge version="v4.5.0" />

Password hashing algorithm used when storing user passwords. Replaced the previous MD5 hashing. Options:

- **`sha256`** — Default. Good security and excellent performance.
- **`argon2id`** — Highest security. More CPU-intensive; recommended for environments that do not require frequent password verifications.

## Related

- [Response Header Hardening](./response-headers.md) — Setting browser security headers (`X-Content-Type-Options`, CSP, etc.) and cache-control on Harper responses.
- [JWT Authentication](./jwt-authentication.md)
- [Basic Authentication](./basic-authentication.md)
- [Users & Roles / Configuration](../users-and-roles/configuration.md)
