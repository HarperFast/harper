---
title: MCP Configuration
sidebar_position: 20
sidebar_label: 'Configuration'
---

# MCP Configuration

<VersionBadge version="v5.1.0" />

All MCP configuration lives under the top-level `mcp:` block in `harper-config.yaml`. Each profile (`operations`, `application`) is enabled by the **presence** of its sub-block — there is no separate `enabled` flag. A minimal "turn it on" config is therefore just:

```yaml
mcp:
  operations: {}
  application: {}
```

That boots both profiles with default settings: the operations profile mounts at `/mcp` on the operations server, the application profile mounts at `/mcp` on the application HTTP server, and the default allow lists / rate limits apply.

A key Harper does not know under `mcp`, `mcp.operations`, `mcp.application`, their `rateLimit` or `mcp.session` fails validation, so a misspelled setting such as `authenticaton:` stops Harper from starting instead of being ignored. <VersionBadge type="changed" version="v5.4.2" /> Before v5.4.2 only `mcp.application.authentication` refused unknown keys.

## `mcp.operations.*`

Configures the operations-profile MCP endpoint that wraps Harper's operation catalog.

### `mcp.operations.mountPath`

Type: `string`

Default: `/mcp`

URL path the MCP endpoint mounts on. Change it if `/mcp` collides with another route in your application.

The path is literal <VersionBadge type="changed" version="v5.5.0" />: a `:` is part of the path, not a route parameter, and a path containing `*` or `?` is refused, with an error logged and no operations endpoint registered. Before 5.5, both were Fastify route syntax.

### `mcp.operations.allow`

Type: `array<string>` (glob patterns or literal operation names)

Default: `['describe_*', 'list_*', 'search_*', 'get_job', 'get_status', 'get_analytics', 'get_metrics', 'system_information', 'read_log', 'read_audit_log']`

Operations exposed as MCP tools. Glob `*` matches any sequence of characters; literal names match exactly. Setting `allow` **replaces** the default list; it does not merge. To add destructive or sensitive operations to the surface (e.g. `set_configuration`, `drop_table`), include them here explicitly.

The default list intentionally avoids `get_*` as a glob because that pulls in `get_configuration` (which can return TLS / S3 / authentication secrets), `get_components` / `get_component_file` / `get_custom_function*` (which return component source that can embed secrets), `get_backup`, and `get_deployment*`. These are all gated by `verifyPerms` at dispatch, but defaulting to "expose them to an LLM if a super_user calls them" is the wrong default — opt them in deliberately.

This setting is not MCP-only. With [`agent.enabled`](../configuration/options.md#agent) on, the built-in agent's operations tools are drawn from this same allow list, so anything you add here becomes a tool the agent can call on its own initiative — and `agent.allowDestructive` and `agent.autoApprove` only cover the operations on the [curated destructive set](./tool-metadata.md), which is not every damaging operation. Read [Agent operations](../operations-api/operations.md#agent) before widening this list on a node with the agent enabled.

### `mcp.operations.deny`

Type: `array<string>` (glob patterns or literal operation names)

Default: `[]`

Operations to filter out **after** the allow list has been applied. Useful for taking back a single operation that a broad allow glob would otherwise expose.

### `mcp.operations.maxTools`

Type: `integer` (minimum 1)

Default: `200`

Maximum number of tools returned in a single `tools/list` response page. The MCP cursor is used to page through any overflow.

### `mcp.operations.rateLimit.*`

See [`mcp.<profile>.rateLimit.*`](#mcpprofileratelimit) below — the schema is identical for both profiles.

Default per-profile values for `operations`: `perToolPerSecond: 10`, `perToolBurst: 20`, `sessionConcurrency: 25`, `sessionPerSecond: 100`, `initializePerSecond: 10`, `initializeBurst: 50`.

## `mcp.application.*`

Configures the application-profile MCP endpoint that walks your exported `Resource` classes. `mountPath`, `maxTools` and `rateLimit` work as they do for `mcp.operations`. `allow` and `deny` filter tool names here too, with a different default, described below.

### `mcp.application.allow`

<VersionBadge type="changed" version="v5.4.1" />

Type: `array<string>` (glob patterns or literal tool names)

Default: unset (every tool)

Tools the application profile exposes, matched by tool name with the same glob rules as `mcp.operations.allow`. Unlike the operations profile there is no curated default: when `allow` is unset or empty, every generated verb tool (`get_<resource>`, `search_<resource>`, `create_<resource>`, ...) and every custom [`mcpTools`](./tools-and-resources.md#custom-mcptools-opt-in) entry is exposed. When set, it applies to both kinds, and a tool it filters out is neither listed by `tools/list` nor callable through `tools/call`.

Before v5.4.1 this key was accepted but ignored.

### `mcp.application.deny`

<VersionBadge type="changed" version="v5.4.1" />

Type: `array<string>` (glob patterns or literal tool names)

Default: `[]`

Tool names to filter out after `allow` has been applied. Before v5.4.1 this key was accepted but ignored.

### `mcp.application.generatedTools`

<VersionBadge version="v5.4.1" />

Type: `boolean`

Default: `true`

Set to `false` to stop generating verb tools from exported Resources, so the only tools the profile lists are the custom `mcpTools` your components declare (still subject to `allow` and `deny`). This lets a component publish a curated tool set without its other REST exports becoming tools, and without listing each tool name in `allow`. It changes tools only: custom `mcpPrompts` and `mcpResources` are unaffected, and exported tables stay listed and readable through `resources/list`, `resources/read` and `resources/subscribe`, under the caller's permissions as before.

`allow`, `deny` and `generatedTools` are read whenever the application tool set is rebuilt (at startup, and when schemas or registered Resources change), not on every request as the operations profile's lists are, so an edited value may not apply until the next rebuild or restart.

### `mcp.application.stateless`

<VersionBadge version="v5.4.2" />

Type: `boolean`

Default: `false`

Set to `true` to serve the application profile without sessions, so that any node of a deployment can answer any request. Use it when the nodes sit behind DNS load balancing or another router that can send a client's consecutive requests to different nodes. Sessions are stored in `system.mcp_session`, which is not replicated, so without this setting a request that reaches another node gets `404` for its `Mcp-Session-Id` and the client has to initialize again.

With `stateless: true`:

- `initialize` returns no `Mcp-Session-Id` and stores nothing. Clients then send none, as the MCP Streamable HTTP transport allows.
- Every `POST` is authenticated and answered on its own. An `Mcp-Session-Id` header, if a client sends one, is ignored, and any supported `MCP-Protocol-Version` is accepted.
- `GET` and `DELETE` answer `405` with `Allow: POST`: there is no notification stream to open and no session to end.
- `initialize` advertises `tools`, `resources`, `prompts` and `completions` without `listChanged`, `resources.subscribe` or `logging`. `resources/subscribe`, `resources/unsubscribe` and `logging/setLevel` answer the JSON-RPC error `-32601`.
- Tool calls still stream progress when the client asks for it, but a tool cannot send server-to-client requests (sampling, elicitation, roots), and `notifications/cancelled` has no effect. A streaming call is still stopped when its connection closes. A tool can still send the person to a URL by throwing [`UrlElicitationRequiredError`](./tools-and-resources.md#asking-the-person-to-open-a-url), which is the call's own reply; see [`urlElicitation`](#mcpapplicationurlelicitation).
- `sessionId` is absent from a tool's context, a prompt's render context, the [durable quota handler](#durable-quota-handler)'s argument and audit entries.
- The per-session [rate limits](#mcpprofileratelimit) apply per user and client address instead, in memory on each thread of each node. Past 100,000 tracked pairs on a thread, new pairs share 64 buckets.

Turn it on for every node of a deployment at the same restart: first upgrade every node to a version that has it, then set it on every node and restart them together. While some nodes are stateless and others are not, a request that moves from a stateless node to a stateful one gets `400` (no `Mcp-Session-Id`), and one that moves the other way loses its session. Once every node is stateless, a client connected before the switch keeps working: its `Mcp-Session-Id` is ignored. The value must be the boolean `true`; a quoted `"true"` fails validation. It is read when the profile starts, so a change applies after a restart.

### `mcp.application.urlElicitation`

<VersionBadge version="v5.5.0" />

Type: `string` (`auto`, `error` or `result`)

Default: `auto`

How Harper answers a tool that throws [`UrlElicitationRequiredError`](./tools-and-resources.md#asking-the-person-to-open-a-url) to send the person to one or more URLs:

- `auto` sends the JSON-RPC error `-32042` (`URLElicitationRequiredError`) to a client that declared URL-mode elicitation (`capabilities.elicitation.url`) at `initialize`, and an `isError` tool result carrying the same message and links to any other client. With [`stateless: true`](#mcpapplicationstateless) Harper keeps no client capabilities, so `auto` always sends the result.
- `error` also sends `-32042` where Harper does not know the client's capabilities, which with `stateless: true` is every call. Set it on a stateless endpoint whose clients you have tested with URL-mode elicitation, on every node. A session whose client declared no URL mode still gets the result.
- `result` always sends the `isError` result, whatever the client declared.

A client that does not handle `-32042` treats it as a failed call and usually drops the links, which travel in the error's `data`; that is why Harper sends it only to a client that declared URL mode unless told otherwise. The value is read each time a tool sends the person to a URL.

### `mcp.application.instructions`

<VersionBadge version="v5.4.2" />

Type: `string` (at most 16,384 characters)

Default: unset

Text the application profile returns as `instructions` in its `initialize` result. A client can give it to its model as guidance about the whole server: what it is for, how its tools fit together, and what it cannot do. Use it for orientation that would otherwise have to be repeated in tool descriptions. A longer or empty string, or a value that is not a string, fails validation. When it is unset, `initialize` has no `instructions` field unless a component supplies one with [`server.setMcpInstructions`](#serversetmcpinstructionsinstructions). The operations profile never sends `instructions`. It is read when the profile starts, so a change applies after a restart.

### `server.setMcpInstructions(instructions)`

<VersionBadge version="v5.4.2" />

Sets the `instructions` from a component, so an application can supply them without editing the node's configuration:

```javascript
// resources.js
server.setMcpInstructions(
	'Read-only access to your organizations and clusters. To change anything, open the Studio link a result gives you.'
);
```

`mcp.application.instructions` in config takes precedence over it. The latest call wins; `server.setMcpInstructions(undefined)` (or `''`) clears it. A value that is not a string throws a `TypeError`, and one longer than 16,384 characters throws a `RangeError`, leaving the previous value in place. Each thread keeps its own value, like the components that set it, so call it at module load as in the example.

### `mcp.application.serverCard`

<VersionBadge version="v5.4.2" />

Type: `object`

Default: unset

The [MCP server card](https://modelcontextprotocol.io/seps/2127-mcp-server-cards) (SEP-2127) the application profile serves at `<mountPath>/server-card` (`/mcp/server-card` by default), so that a client can discover the server before it connects. The fields are:

- `name` - a namespaced name such as `com.example/weather`: 3 to 200 characters, letters, digits, `.` and `-`, then `/`, then letters, digits, `.`, `_` and `-`.
- `description` - 1 to 100 characters.
- `title` - optional, 1 to 100 characters.
- `version` - optional, the server's version (not a range such as `^1.2.3` or `1.x`); Harper's version when unset.
- `websiteUrl` - optional, an absolute `http` or `https` URL.
- `icons` - optional, at most 32 objects with `src` (an `http`, `https` or `data:` URI) and optional `mimeType`, `sizes` (such as `["64x64"]` or `["any"]`) and `theme` (`light` or `dark`).
- `url` - optional, the public `https` URL of the MCP endpoint, which the card lists in `remotes`. When unset, the URL is built from the protocol and host of the request for the card, and the response varies by `Host`. Set it when Harper sits behind a proxy that changes either.

An unknown or invalid field fails validation. The fields may also come from a component through [`server.setMcpServerCard`](#serversetmcpservercardcard); a field set here takes precedence over the same field set there. Until `name` and `description` are both supplied, `<mountPath>/server-card` answers `404`. It is read when the profile starts, so a change applies after a restart.

The card is public. It answers without credentials, even when [`authentication.required`](#mcpapplicationauthenticationrequired) is set, and ignores any credential a request carries. Do not put anything in it you would not publish. The response is:

```http
HTTP/1.1 200 OK
Content-Type: application/mcp-server-card+json
Access-Control-Allow-Origin: *
Cache-Control: public, max-age=3600
ETag: "..."
```

```json
{
	"$schema": "https://static.modelcontextprotocol.io/schemas/v1/server-card.schema.json",
	"name": "com.example/weather",
	"description": "Forecasts and alerts for any city.",
	"version": "1.2.0",
	"remotes": [
		{
			"type": "streamable-http",
			"url": "https://weather.example.com/mcp",
			"supportedProtocolVersions": ["2025-11-25", "2025-06-18", "2025-03-26"]
		}
	]
}
```

`HEAD` returns the same headers, a request whose `If-None-Match` matches the `ETag` gets `304`, and `OPTIONS` answers a browser's preflight with `204`. Other methods get `405`. Harper does not serve `/.well-known/ai-catalog.json`, which SEP-2127 makes optional.

### `server.setMcpServerCard(card)`

<VersionBadge version="v5.4.2" />

Supplies the server card fields from a component, with the same fields and rules as [`mcp.application.serverCard`](#mcpapplicationservercard):

```javascript
// resources.js
server.setMcpServerCard({
	name: 'com.example/weather',
	title: 'Weather',
	description: 'Forecasts and alerts for any city.',
	websiteUrl: 'https://weather.example.com',
});
```

The card is checked and copied when you call it, so an invalid field throws a `TypeError` at load and leaves the previous card in place, and changing the object afterwards changes nothing. `name` and `description` may come from config instead. The latest call wins, and `server.setMcpServerCard(undefined)` clears it. Each thread keeps its own card, like the components that set it, so call it at module load.

### `mcp.application.searchMaxResults`

Type: `integer` (minimum 1)

Default: `1000`

Hard cap on the number of records a generated `search_<resource>` tool can return per call. Clients still pass `limit`, but the server clamps to this ceiling regardless of what the client requests — bounded to keep a runaway agent from exhausting memory.

Default per-profile rate-limit values for `application`: `perToolPerSecond: 25`, `perToolBurst: 50`, `sessionConcurrency: 50`, `sessionPerSecond: 200`, `initializePerSecond: 10`, `initializeBurst: 50`.

### `mcp.application.authentication.required`

<VersionBadge version="v5.4.1" />

Type: `boolean`

Default: `false`

When `true`, the application profile serves only authenticated requests. A `POST`, `GET` or `DELETE` to the mount with no principal is answered with `401` and is not processed: no session is created, and no tool, prompt or resource is listed or called. The `401` carries the challenge an OAuth MCP client follows to sign in ([RFC 9728](https://www.rfc-editor.org/rfc/rfc9728.html)):

```http
HTTP/1.1 401 Unauthorized
WWW-Authenticate: Bearer resource_metadata="https://app.example.com/.well-known/oauth-protected-resource/mcp"
```

Some clients, such as Claude's connectors, start their OAuth flow only after this `401`. When the profile allows anonymous access, those clients take its `200` to mean the server needs no sign-in.

The metadata URL is [`resourceMetadata`](#mcpapplicationauthenticationresourcemetadata) when set. Otherwise it is the URL the registered [Bearer validators](../http/api.md#serverregisterbearervalidatorvalidator-options) declare with `challenge`, provided every validator that declares one names the same URL. With neither, the challenge is `Bearer realm="Harper"`, and Harper logs a warning once.

A Bearer token that Harper or a validator rejects is answered with `error="invalid_token"` and, when one is known, a metadata URL, whether or not this setting is on. <VersionBadge type="changed" version="v5.4.2" /> When a validator refused the token (it threw a credential rejection, the token it accepted has expired, or the user it named does not exist or is inactive), the URL is the one that validator declared, or none when it declared none, since another validator's authorization server did not issue the token. Otherwise it is the URL chosen as above. `resourceMetadata` still takes precedence. Any Harper principal still authenticates: Basic credentials, Harper's own tokens, a session, a validator's token, or a connection trusted by [`authorizeLocal`](../security/configuration.md#authorizelocal). The value must be the boolean `true`; a quoted `"true"` fails validation.

The operations profile has no such setting, because Bearer validators do not run on the operations API.

### `mcp.application.authentication.resourceMetadata`

<VersionBadge version="v5.4.1" />

Type: `string`

Default: unset

The URL of the protected-resource metadata document that the application profile's `401` challenges name. It takes precedence over a validator's `challenge`. It must be an `https:` URL with no fragment; `http:` is accepted only for a loopback host (`localhost`, `127.x.x.x` or `[::1]`), for local development. The URL is written into the header as given, so it may contain only visible ASCII characters other than `"` and `\`.

## `mcp.<profile>.rateLimit.*`

Per-session, per-tool token-bucket rate limits. A bucket exists per `(session, tool)` pair plus one per-session bucket across all tools. When either bucket is exhausted, `tools/call` returns `result.isError = true` with `kind: "rate_limited"` — **not** a JSON-RPC error — so the LLM can read the message and back off without the transport tearing down. The one exception is the [`initialize` limit](#mcpprofileratelimitinitializepersecond), which rejects the request with HTTP `429`.

Every numeric key accepts a quoted number in the config file (`"0.5"`) as well as a plain one.

### `mcp.<profile>.rateLimit.perToolPerSecond`

Type: `number` (minimum 0)

Default: `10` (operations) / `25` (application)

Sustained rate at which the per-tool token bucket refills. Set to `0` to disable per-tool throttling on this profile.

### `mcp.<profile>.rateLimit.perToolBurst`

Type: `number` (minimum 0)

Default: `20` (operations) / `50` (application)

Burst capacity of the per-tool token bucket — how many back-to-back calls a single tool can absorb before sustained-rate refill kicks in.

### `mcp.<profile>.rateLimit.sessionConcurrency`

Type: `integer` (minimum 0)

Default: `25` (operations) / `50` (application)

Maximum number of `tools/call` invocations a single session may have in flight at once. Subsequent attempts return `kind: "rate_limited"` with `scope: "concurrency"`.

### `mcp.<profile>.rateLimit.sessionPerSecond`

Type: `number` (minimum 0)

Default: `100` (operations) / `200` (application)

Sustained per-session rate across **all** tools combined. Protects a worker from a single session that spreads its calls across many distinct tools (and so would otherwise dodge `perTool*`).

### `mcp.<profile>.rateLimit.perClientPerSecond`

Type: `number` (minimum 0)

Default: `0` (disabled)

Sustained `tools/call` rate keyed on **client identity** rather than session (5.2.0+). Session-scoped buckets can be evaded by an anonymous client that cycles sessions (`initialize` → call → drop → repeat); the client bucket survives that loop. Identity is the client socket IP by default, or the value derived from [`identityHeader`](#mcpprofileratelimitidentityheader). Denials surface like other rate-limit hits: an `isError` tool result with `kind: 'rate_limited'`, `scope: 'per_client'`.

Like the other buckets, state is in-memory per worker — it does not survive a restart and is not shared across workers. For durable quotas, see the [durable quota handler](#durable-quota-handler).

### `mcp.<profile>.rateLimit.perClientBurst`

Type: `number` (minimum 0)

Default: the `perClientPerSecond` value, floored at `1`

Burst capacity of the per-client bucket. Defaults to the sustained rate so enabling the limit is a one-key change — floored at 1 whole token: a fractional `perClientPerSecond` (e.g. `0.1` for "6 per minute") still yields `perClientBurst: 1` by default, since a bucket capped below one token could never admit a call.

### `mcp.<profile>.rateLimit.initializePerSecond`

Type: `number` (minimum 0)

Default: `10`

Sustained rate of session creation (`initialize`) per client identity (5.4.0+). Set to `0` to turn the limit off. Unlike `perClientPerSecond`, this limit is **on by default**: each session is a persisted row in `system.mcp_session`, kept for [`mcp.session.idleTimeoutSeconds`](#mcpsessionidletimeoutseconds), and the application profile accepts anonymous `initialize`. To keep each row small, `initialize` stores only the names of the client capabilities Harper checks before sending a server-to-client request (`sampling`, `elicitation`, `roots`) and, from 5.5.0, the parts of them it checks (`elicitation.form`, `elicitation.url`, `sampling.tools`), each as `{}`, not the capabilities object the client sent.

Client identity is the socket IP, or the first value of [`identityHeader`](#mcpprofileratelimitidentityheader) when set — the same rules as `perClientPerSecond`. Harper canonicalizes it before counting:

- An IPv4 address with a port, and an IPv4-mapped IPv6 address (`::ffff:192.0.2.1`), count as the plain IPv4 address.
- Any other IPv6 address counts as its `/64`, the block a single client is typically assigned.
- A request with no identity (for example, a Unix-socket ingress with no `identityHeader`) shares one bucket per profile instead of going unthrottled. Past 100,000 tracked identities per profile and worker, new identities also share that bucket.

The bucket is in memory per thread, like the others: it is not shared across threads and does not survive a restart. On the application profile, a client that opens fresh connections spread over the HTTP worker threads can get the configured rate and burst once per worker ([`threads.count`](../configuration/options.md#threads) of them, or the main thread alone when it is `0`); a client that reuses one connection stays on one worker and gets the configured figure. Under Bun, one worker serves the HTTP port, so every client gets the configured figure. The operations profile is served by the main thread only, so it admits the configured figure.

A denied `initialize` gets HTTP `429` with a `Retry-After` header and a JSON-RPC error body, and no session is created:

```json
{
	"jsonrpc": "2.0",
	"id": 1,
	"error": { "code": -32600, "message": "MCP initialize rate limit reached; back off and try again" }
}
```

`Retry-After` is in whole seconds, `ceil(1 / initializePerSecond)` — the time the bucket takes to refill one token. This is an HTTP-level error, not a tool result: there is no `kind: "rate_limited"` on an `initialize` denial.

### `mcp.<profile>.rateLimit.initializeBurst`

Type: `number` (minimum 1)

Default: `50`

Burst capacity of the per-client `initialize` bucket — how many sessions one client identity can open back to back on one thread before the `initializePerSecond` refill applies.

### `mcp.<profile>.rateLimit.identityHeader`

Type: `string`

Default: unset (client identity = socket IP)

Name of a trusted header whose first (client-most) value supplies client identity — for deployments behind a reverse proxy, where every socket IP is the proxy's. Typically `x-forwarded-for`.

**Only set this when the fronting proxy strips or replaces the header on untrusted traffic.** A client-controlled identity header lets callers mint fresh identities per request and bypass per-client limits entirely; Harper logs a startup warning when this key is configured.

## Durable quota handler

An operator-pluggable **durable** quota policy for `tools/call` (5.2.0+). The in-memory buckets above bound instantaneous rates but reset on restart and are per-worker — insufficient as a cost control for a public, unauthenticated, cost-bearing tool (an LLM-backed `answer`, say). A component registers the policy as a **function** with `server.setMcpQuotaHandler`, so the policy is never itself an exposed Resource, and it can be backed by an internal table:

```graphql
# schema.graphql — an INTERNAL per-identity counter. No @export, so no client can read or reset it.
type QuotaCounter @table {
	id: ID @primaryKey
	used: Int
}
```

```javascript
// resources.js
const DAILY_LIMIT = 100;

// The cost-bearing tool clients call (exported — this is the public surface).
export class Answerer extends Resource {
	static mcpTools = [{ name: 'answer', description: 'Answer a question', method: 'doAnswer' }];
	async doAnswer(args) {
		return { answered: args?.q ?? '' };
	}
}

// Register the durable quota policy as a function, backed by the internal counter table.
server.setMcpQuotaHandler(async ({ identity, tool, user, profile, sessionId }) => {
	if (profile !== 'application') return true; // gate per profile in code
	const id = identity ?? 'unknown';
	const existing = await tables.QuotaCounter.get(id);
	const used = (existing?.used ?? 0) + 1;
	await tables.QuotaCounter.put({ id, used });
	if (used > DAILY_LIMIT) {
		return { allowed: false, message: 'daily quota reached', retryAfterSeconds: 3600 };
	}
	return true;
});
```

### `server.setMcpQuotaHandler(handler)`

Registers the durable quota policy (opt-in — no handler registered means calls are allowed). The handler is called before each admitted `tools/call` with `{ identity, tool, user, profile, sessionId }` (`identity` may be `undefined` when no socket IP or header value is available, and `sessionId` is `undefined` on a [stateless](#mcpapplicationstateless) application profile). Return `true` (or any truthy non-object) to allow, or `{ allowed: false, message?, retryAfterSeconds? }` to deny — denials surface as an `isError` tool result with `kind: 'quota_exceeded'` plus the author-supplied `message`/`retryAfterSeconds`. Pass `undefined` to clear the handler.

Because the policy is a plain function and not a Resource, it exposes no `update_/delete_` MCP tools or REST/etc. surface — unlike an exported class, whose inherited CRUD would let a permitted client reset its own counter. Keep any table the handler uses for storage unexported (no `@export`), as above, so it stays off every transport. The latest registration wins, so a reloaded component replaces the previous handler; the single handler receives `profile`, so gate the operations and application profiles in code.

Semantics to know:

- The handler runs **after** the in-memory buckets admit the call, so rate-limited clients cannot spam a table-backed handler.
- **Fail-closed**: a handler that throws **denies** the call. Cost protection that silently disables itself on a bug is worse than a hard failure. The raw error is written to the server log only; the client sees a sanitized message.
- Harper calls the handler once per attempted tool call; counting strategy (increment on check vs on success) is the handler's business.
- **Race-safety is the handler's business too.** It can run concurrently for the same identity — within a worker (interleaving across `await` boundaries) and across workers. A naive read-then-write counter like the example above can undercount under concurrency and admit calls past the limit; make the read-modify-write atomic (a transaction that serializes conflicting writers, a compare-and-set retry loop, or a store with native atomic increments) for production use.

## `mcp.session.*`

Settings that apply to MCP session lifecycle on both profiles. A [stateless](#mcpapplicationstateless) application profile has no sessions, so they do not apply to it.

### `mcp.session.idleTimeoutSeconds`

Type: `integer` (minimum 1)

Default: `1800` (30 minutes)

Idle window after which a session record in `system.mcp_session` is TTL-evicted. The next request bearing the evicted session id receives HTTP 404 and the client is expected to re-`initialize`.

### `mcp.session.allowClientDelete`

Type: `boolean`

Default: `false`

When `true`, Harper accepts client-issued `DELETE /mcp` requests that explicitly terminate a session. When `false` (the default), `DELETE` returns 405 with an `Allow` header — sessions only end via idle eviction or explicit server-side cleanup.

## Security: Origin validation

The MCP endpoint validates the request `Origin` header to defend against DNS-rebinding attacks (a requirement of the MCP Streamable HTTP transport). Validation reuses each profile's existing CORS configuration rather than introducing a separate MCP setting:

- When CORS is **disabled** — or enabled with a `*` (wildcard) allow-list — any `Origin` is accepted. This is appropriate for localhost-only or non-browser clients, where no DNS-rebinding vector exists.
- When CORS is **enabled** with an explicit allow-list, a request whose `Origin` is not in the list is rejected with `403 Forbidden`. The check runs before authentication, so a refused `Origin` gets `403` whether or not it sent a credential, and whether that credential was valid <VersionBadge type="changed" version="v5.5.0" />. The `403` carries `Vary: Origin`, so a cache between client and server does not serve it to another origin. Before 5.5, a refused `Origin` got `401` instead when its credential was refused, or when it sent none to an operations mount or an application mount with `authentication.required`.
- A request with no `Origin` header at all (for example `curl` or server-to-server traffic) is always accepted — DNS rebinding only applies to browser-initiated requests.

**Secure default:** any deployment that exposes the MCP endpoint to browsers beyond loopback should enable CORS with an explicit (non-`*`) allow-list — that is what activates Origin-based DNS-rebinding protection.

The two profiles ship with **different CORS defaults**, but both accept any `Origin` out of the box:

- Application profile (HTTP port): `http.cors` + `http.corsAccessList`. Default: CORS **disabled**, so any `Origin` is accepted.
- Operations profile (operations port): `operationsApi.network.cors` + `operationsApi.network.corsAccessList`. Default: CORS **enabled with a `*` allow-list**, so any `Origin` is still accepted until you replace `*` with explicit origins.

## Example

A common deployment pattern that locks down the operations profile to a small explicit set, enables MCP DELETE for graceful client logout, raises per-tool throughput for the application profile, and lowers how fast one client can open application-profile sessions:

```yaml
mcp:
  operations:
    allow:
      - describe_all
      - describe_database
      - system_information
      - get_job
    rateLimit:
      perToolPerSecond: 5
      perToolBurst: 10
  application:
    searchMaxResults: 500
    rateLimit:
      perToolPerSecond: 50
      perToolBurst: 100
      initializePerSecond: 2
      initializeBurst: 20
  session:
    idleTimeoutSeconds: 3600
    allowClientDelete: true
```
