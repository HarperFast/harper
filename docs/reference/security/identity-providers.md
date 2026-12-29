---
id: identity-providers
title: External Identity Providers
sidebar_position: 55
sidebar_label: 'External Identity Providers'
---

<VersionBadge version="v5.5.0" />

Harper can accept JSON Web Tokens issued by an external identity provider (Auth0, Okta, Microsoft Entra ID, Cognito, Firebase, Keycloak, or your own service) without a Harper user record per person. You register the provider once. A request that carries one of its tokens is then authenticated as a **provider principal**: a user that exists only for that request, built from the verified token's claims and given a Harper role by a mapping you configure.

Use this when the people or devices calling Harper are managed somewhere else, and Harper should trust that system's tokens rather than keep its own copy of every account. To give one of those principals access to only some rows of a table, see [`@rowAccess`](../database/schema.md#rowaccess).

## Registering a provider

Providers are rows in the `system.hdb_identity_provider` table, managed with three operations. All three require `super_user`. In a cluster the table replicates, so a provider added on one node applies on every node.

```json
{
	"operation": "add_identity_provider",
	"name": "acme",
	"issuer": "https://acme.us.auth0.com/",
	"audience": "https://api.acme.example",
	"algorithms": ["RS256"],
	"principal": {
		"id": "sub",
		"claims": { "tenant": "https://acme.example/tenant", "email": "email" }
	},
	"roles": {
		"claim": "https://acme.example/roles",
		"map": { "admin": "acme_admin", "member": "acme_member" },
		"default": "acme_member"
	}
}
```

| Field              | Required | Description                                                                                                                                                                                                                                                                     |
| ------------------ | -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `name`             | yes      | 1-64 letters, numbers, `_` or `-`. Principals are named `<name>:<id>`. Adding a provider with an existing name replaces it.                                                                                                                                                     |
| `issuer`           | yes      | The token's `iss`. A trailing slash is ignored, so `https://acme.us.auth0.com` and `https://acme.us.auth0.com/` both match.                                                                                                                                                     |
| `audience`         | yes      | A string or a list of up to 16. The token's `aud` must contain one of them. Two enabled providers for one issuer may not share an audience.                                                                                                                                     |
| `algorithms`       | yes      | The signing algorithms to accept: any of `RS256`, `RS384`, `RS512`, `PS256`, `PS384`, `PS512`, `ES256`, `ES384`, `ES512`. Symmetric (`HS*`) and `none` are not supported.                                                                                                       |
| `jwksUri`          | no       | The provider's JSON Web Key Set URL (`https` only). Without it, Harper reads `jwks_uri` from `<issuer>/.well-known/openid-configuration`.                                                                                                                                       |
| `principal.id`     | no       | The claim that becomes the principal's id (`context.user.id`). Default `sub`. A token without it is refused.                                                                                                                                                                    |
| `principal.claims` | no       | Local names mapped to token claims, copied to `context.user.claims`. Only listed claims are kept. Local names are letters, digits and `_`.                                                                                                                                      |
| `roles.claim`      | no       | The claim that holds the provider's roles or groups (a string or a list).                                                                                                                                                                                                       |
| `roles.map`        | no       | Provider values mapped to Harper role names. The first entry, in the order listed, whose value the token carries decides the role. Values match as strings; for one that looks like a number, such as `"10"`, list `["10", role]` pairs, since an object moves such keys first. |
| `roles.default`    | no       | The Harper role for a token that matches no `roles.map` entry. Without it, such a token is refused. A provider needs `roles.default` or `roles.map`.                                                                                                                            |
| `clockTolerance`   | no       | Seconds of clock skew to allow on `exp` and `nbf`, so a principal stays authenticated until `exp` plus this. Default 60, at most 300.                                                                                                                                           |
| `enabled`          | no       | `false` keeps the row but stops accepting its tokens. Default `true`.                                                                                                                                                                                                           |
| `description`      | no       | Free text, returned by `list_identity_providers`.                                                                                                                                                                                                                               |

The roles a provider maps to are ordinary Harper roles. A role that grants `super_user` or `cluster_user` is refused: a token whose mapping lands on one is rejected. `add_identity_provider` returns a `warning` when a role it names does not exist yet or grants either permission.

`list_identity_providers` returns every provider, including disabled ones, and reports any stored row Harper cannot use in an `invalid_reason` field. `drop_identity_provider` takes the `name` and removes it.

## What Harper checks

A Bearer token whose `iss` matches an enabled provider is verified against that provider:

- the `alg` header is one of the provider's `algorithms`, checked before any key is fetched;
- the signature verifies with the key from the provider's key set named by the token's `kid`;
- `iss` and `aud` match, and `exp` is present and not past (`nbf` too, when present);
- the id claim is a non-empty string or number, at most 256 characters.

Harper caches each provider's keys and refreshes them in the background, so a request does not wait on the provider once its keys are known. A token signed with a key Harper has not seen triggers one fetch of the key set.

A token that fails any check is treated as a failed login. On application endpoints (REST, WebSockets, your own resources) the request continues as anonymous, as it does for any rejected credential, and is refused by whatever requires a user.

Do not also accept a provider's issuer in your own Bearer validator. A token no enabled provider claims goes to the validators, so while a thread starts and has not yet read its providers, or after a provider is disabled, a validator that accepts the token admits a user that `@rowAccess` does not scope.

## The provider principal

`context.user` (and `getUser()`) for such a request is:

```javascript
{
	username: 'acme:auth0|5f7c...',   // <provider name>:<id>
	id: 'auth0|5f7c...',              // the principal.id claim
	provider: 'acme',
	claims: { tenant: 't-42', email: 'ada@example.com' },   // principal.claims, frozen
	role: { /* the mapped Harper role */ },
}
```

There is no `hdb_user` record behind it, and none is created. The role decides what it may do, as for any user, with these limits:

- It cannot use the operations API. The operations API does not accept provider tokens (`401`), and an operation that application code runs with the principal's context and `authorize` set to `true` in [`server.operation()`](../http/api.md#serveroperationoperation-context-authorize) is refused with `403`. So a provider principal cannot create tokens, users or roles, or run SQL, through either.
- It cannot run an operation that is a [job](../database/jobs.md), such as an export, a bulk load or `delete_records_before`. These are refused with `403` even when application code calls `server.operation()` without `authorize`, because a table's `@rowAccess` rules are not applied inside a job. Without `authorize`, any other operation is limited only by its own checks, and not all of them apply the rules, so application code must choose the operation itself rather than take it from the request.
- It stops being authenticated when the token expires, after the provider's `clockTolerance`. A session or MQTT connection opened with the token ends then too.
- Changing, disabling or dropping its provider ends it: requests with the token are verified again under the new definition, sessions and MQTT wills started under the old one are no longer honored, and open subscriptions end. Re-enabling the provider, or adding it again, does not bring those sessions and wills back, and Harper fetches the provider's keys again rather than reusing the ones cached before, so a key rotated out while the provider was disabled no longer verifies. An MQTT connection is closed at its next packet or delivery, with reason code `0x87` (Not authorized), and the client reconnects with its token. Changing the Harper role it maps to ends open subscriptions the role no longer allows, and closes its MQTT connections the same way; when the `hdb_role` table keeps no audit log, an MQTT connection notices at its first packet or delivery 30 seconds or more after the change, rather than at its next one.

## Browsers and sessions

A browser cannot send an `Authorization` header on an `EventSource` or `WebSocket` connection. To use a provider token there, exchange it for a Harper session cookie first: send any HTTP request (not a WebSocket upgrade) with the token as a Bearer credential and the header `X-Hdb-Session: create`.

```http
GET /Notes/ HTTP/1.1
Authorization: Bearer eyJhbGciOiJSUzI1NiIs...
X-Hdb-Session: create
```

The response sets a new session cookie, and later requests with the cookie are authenticated as the same principal until the token expires. A cross-origin page needs `X-Hdb-Session` among the allowed CORS headers; it is in the default [`http.corsAccessControlAllowHeaders`](../http/configuration.md#httpcorsaccesscontrolallowheaders). Code running in Harper can do the same with `request.login(undefined, undefined, token)`. Neither works for a request that [cannot use a session](./configuration.md#enablesessions), such as one from a local HTML file: the exchange is answered with `401`, and the call rejects with status `403`. Sessions must be enabled ([`authentication.enableSessions`](./configuration.md#enablesessions), on by default).

The session ends at the token's expiry or the session cookie's, whichever comes first, fixed when it starts: updating or deleting the session's data does not change it. Code running in Harper can end it sooner by signing it out: a `request.session.update()` that sets `user`, to `null` included, ends the provider session, even when the update copies the rest of the session (`{ ...request.session, user: null }`). Any later login ends it too, with a password, a Harper token or another provider token, and continues under a new session cookie. Signing out stops the cookie authenticating later requests; a subscription the session already opened runs until the session's expiry, or until its provider, role or `@rowAccess` rules change.

## MQTT

An MQTT client sends the provider token as the CONNECT **password**. MQTT requires a user name whenever a password is sent; Harper does not read it, so any value works. The connection is authenticated as the provider principal, and Harper disconnects it with reason code `0xA0` (Maximum connect time) when the token expires. The client reconnects with a fresh token. A [last will](../mqtt/overview.md#last-will) registered on such a connection is published with the principal's role, and is dropped if the provider or its role has been removed by then.
