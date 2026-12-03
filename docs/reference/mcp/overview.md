---
title: MCP Overview
sidebar_position: 10
sidebar_label: 'Overview'
---

# MCP Overview

<VersionBadge version="v5.1.0" />

Harper implements the [Model Context Protocol](https://modelcontextprotocol.io) (MCP) as a first-class server-side surface, letting large-language-model hosts (Claude Desktop, Cursor, Zed, custom agents) discover and invoke Harper operations, resources, and tables through a standard wire protocol. The MCP server runs in-process inside Harper — there is no separate addon, no sidecar, and no out-of-process broker.

## What MCP gives you

- **Tool discovery and invocation.** LLM hosts get a typed list of operations they can call (`tools/list`) and a uniform JSON-RPC invocation envelope (`tools/call`). Per-tool input schemas come from Harper's operation catalog (operations profile) or from your `Table.attributes` and exported `Resource` classes (application profile).
- **Resource exposure.** Synthetic `harper://` URIs surface metadata (server info, OpenAPI document, table schemas, operations catalog), and `harper+rest://` URIs mirror your application's REST surface so hosts can resolve real REST endpoints in-process. Components can also publish their own content under author-chosen URIs with a static `mcpResources` array.
- **Server-push notifications.** `notifications/tools/list_changed` and `notifications/resources/list_changed` fire over an open Server-Sent Events channel when role mutations or schema changes alter what a session can see.
- **Resource subscriptions.** <VersionBadge version="v5.1.10" /> Subscribe to a row-backed application resource with `resources/subscribe` and receive a `notifications/resources/updated` push whenever that record (or table) changes, driven by Harper's audit-log change feed. Custom resources can be subscribable too, by declaring `subscribe` (Added in: v5.4.0). See [Resource Subscriptions](./subscriptions.md).
- **Resumable notification streams.** <VersionBadge version="v5.1.10" /> A dropped GET-SSE connection can reconnect with a `Last-Event-ID` header and replay the notifications it missed from a bounded per-session buffer, so a brief network blip doesn't lose `list_changed` / `resources/updated` events. See [Resource Subscriptions](./subscriptions.md#resuming-a-dropped-stream).
- **Per-session bookkeeping.** Sessions persist for the configured idle window; `Mcp-Session-Id` ties JSON-RPC requests, GET-SSE notifications, and the optional DELETE-session cleanup together. Sessions are local to the node that created them; an application profile served by several nodes behind DNS load balancing can run [without sessions](./configuration.md#mcpapplicationstateless) instead.
- **Built-in auth and RBAC.** Harper's existing Basic, JWT, and mTLS authentication paths run unchanged on the MCP endpoint. Tool and resource visibility is filtered through your role's `permission` block (`super_user`, `structure_user`, per-operation, per-table, per-attribute).
- **Audit + rate limits.** Every `tools/call` writes to Harper's audit log (with credential redaction); per-session and per-tool token-bucket rate limits prevent a runaway agent from overwhelming a Harper worker, and a per-client limit on `initialize` (on by default, 5.4.0+) bounds how fast one client can create sessions. See [`mcp.<profile>.rateLimit.*`](./configuration.md#mcpprofileratelimit).

## Protocol versions supported

| Version      | Status     | Notes                                                                                                                               |
| ------------ | ---------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| `2025-11-25` | Preferred  | <VersionBadge version="v5.5.0" /> Answered to a client that asks for it, and to any client that asks for a version not listed here. |
| `2025-06-18` | Supported  | Answered to a client that asks for it; the preferred version before 5.5.0.                                                          |
| `2025-03-26` | Backcompat | Accepted for clients that pin to the earlier rev.                                                                                   |
| Other        | Negotiated | Per spec, Harper responds with the preferred version; clients downgrade or disconnect.                                              |

A client gets the version it asks for when Harper supports it, and the preferred version otherwise, as the MCP lifecycle requires. Every later request on the session must carry that version in `MCP-Protocol-Version` or omit the header; any other value gets `400`, once the request passes the method checks (a `DELETE` with [`allowClientDelete`](./configuration.md#mcpsessionallowclientdelete) off gets `405` first). A [stateless](./configuration.md#mcpapplicationstateless) endpoint accepts any supported version on each request.

Harper treats the client's declared capabilities the same way under every version. In particular, a tool's server-to-client requests follow the 2025-11-25 rules for every client: an elicitation is sent only in a mode the client declared (`elicitation: {}` means form mode only), and a sampling request with `tools` only to a client that declared `sampling.tools`. See [Server-to-client requests](./tools-and-resources.md#server-to-client-requests).

## The two profiles

Harper exposes MCP through one or two profiles, each mounted on its own endpoint and gated by its own config block. A profile is enabled if its sub-block exists in `mcp:` config — there is no separate `enabled` flag.

### Operations profile (`mcp.operations`)

Wraps Harper's operation catalog (the same set of operations the REST `/operation` endpoint and the legacy `OPERATIONS_API` accept). Mounts on the **operations server** (default port `9925`).

- Default-allowed surface (read-only): `describe_*`, `list_*`, `search_*`, plus an explicit safe-getter list (`get_job`, `get_status`, `get_analytics`, `get_metrics`), `system_information`, `read_log`, `read_audit_log`.
- Operators opt destructive or sensitive operations in via `mcp.operations.allow`. Destructive operations carry `destructiveHint: true` so well-behaved MCP clients can prompt before invoking.
- Tool dispatch goes through the same `chooseOperation` + `processLocalTransaction` path as REST `/operation` — `verifyPerms` runs unchanged.

### Application profile (`mcp.application`)

Walks your application's exported `Resource` classes and generates one MCP tool per implemented REST verb. Mounts on the **application HTTP server** (the same listener that serves your REST endpoints).

- For each exported Resource, Harper emits `get_<name>`, `search_<name>`, `create_<name>`, `update_<name>`, and `delete_<name>` tools when the corresponding verb is implemented on the prototype.
- Input schemas are derived from `Table.attributes`. They are built once at registration time and are identical for every caller — `attribute_permissions` is enforced when the tool runs, not reflected in the advertised schema. What RBAC filters is the tool _list_: `tools/list` omits a Resource's verb tools unless the caller holds the matching table-level permission.
- Components can opt non-verb instance methods into the MCP surface by declaring a static `mcpTools` array on the Resource class.
- A Resource is excluded from the MCP surface when its registration sets `exportTypes.mcp = false`.

See [MCP Tools and Resources](./tools-and-resources.md) for the full generation rules and visibility model.

## What's next

- **Configuration** — see [MCP Configuration](./configuration.md) for the full set of config knobs.
- **CLI** — see [Harper MCP CLI](./cli.md) for the `harper mcp` subcommand that bridges stdio MCP hosts (Claude Desktop, Cursor, Zed) to a running Harper instance.
- **Migration** — if you are coming from the `HarperFast/mcp-server` external addon, see [MCP Migration](./migration.md).
- **Tool metadata** — see [Tool Metadata](./tool-metadata.md) for what fields appear on each generated tool descriptor and where the data comes from.

## Out of scope for v1

The following items are explicitly deferred to a follow-on release:

- OAuth 2.1 PRM (Protected Resource Metadata) authorization.
- Immediate cross-worker application of `logging/setLevel`: a level set by another worker takes effect on the GET stream at its next reconnect.
- Sharing notification replay history between workers. The live GET stream belongs to one worker, but the session accepts subscribe POSTs on other workers and [persisted resource subscriptions](./subscriptions.md#scope-and-durability) can restore on a new worker.
- TypeScript type reflection into JSON Schema for custom `mcpTools` entries (schemas are hand-authored).
- Global REST/operations rate limiting — the MCP rate limits (per-session, per-tool, per-client, and `initialize`) apply to the MCP surface only.
