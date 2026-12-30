# components/mcp/ — Design notes

The MCP Streamable-HTTP surface.

**Read this when:** adding or changing an MCP method, tool, prompt or profile.

Index of every design note: [DESIGN.md](../../DESIGN.md).

---

## MCP protocol surface (`components/mcp/`)

The MCP Streamable-HTTP transport (spec `2025-11-25`; `2025-06-18` and `2025-03-26` are also negotiated) is
served at `/mcp` under **two profiles**: an
_operations_ profile (mounted on the Fastify operations server) and an _application_ profile (mounted on
the Harper application HTTP server). Both share `transport.ts` (the JSON-RPC dispatcher) but differ in what
they expose — operations surfaces management operations as tools; application surfaces exported
Resources/tables. Profile gating runs throughout (`completeResourceArgument`, prompt visibility, tool
`visibleTo`), so when adding a method, decide which profile(s) it belongs to rather than assuming both.

A handful of design points are non-obvious and easy to break:

- **The application profile reads its own request body, so it enforces `http.maxRequestBodySize` itself.**
  `readBody` in `adapters/harperHttp.ts` shares `getMaxRequestBodySize()` with the REST reader, answers 413
  for a declared `Content-Length` over the limit or once the streamed bytes pass it, and keeps a discarding
  `'data'` listener on the body afterwards: once a uWS body has been read from, the server neither drops
  nor pauses the rest of it after the response. Like REST, it does not close the connection or bound the discard. The
  operations profile is capped by Fastify's `bodyLimit` instead. The two early 401s (a settled credential
  rejection, and no principal on a required mount) discard the unread body the same way (`discardBody`).
- **A required application mount lets no request without a principal reach the transport (#4344).** With
  `mcp.application.authentication.required`, `createHarperHttpHandler` answers any method but `OPTIONS` with
  no `request.user.username` with 401 before reading the body, so no anonymous session, tool listing or call
  exists; OAuth MCP clients such as Claude start sign-in only on that 401. The response is marked with
  `ownAuthenticationChallenge` so `security/auth.ts` keeps its `Bearer resource_metadata` challenge instead
  of replacing it or redirecting a browser; unmarked route 401s are rewritten as before. The metadata URL
  is the configured one; else, for a token a validator refused, that validator's own `challenge` or none
  (`markRejectingValidator` tags the rejection for its request in `runBearerValidators` and `principalFromClaim`, and
  `deferCredentialRejection` copies it onto the frozen record as `validatorResourceMetadata`; a validator unregistered
  during the call leaves its rejection untagged); else the active
  validators' `challenge` only when every validator that declares one names the same URL
  (`declaredResourceMetadata`): registrations are worker-global and load in no fixed order, so a
  disagreement could point a client at an authorization server that does not protect this mount.
- **The server card's route runs no authentication (#4347).** `<mountPath>/server-card` is a route of its own,
  registered without `after: 'authentication'`. Sub-routes dispatch longest path first, and a sub-route's chain
  includes `authentication` only when one of its entries names it in `after` (`resolveDeps`), so a card request
  never reaches it: no 401 for a missing principal on a required mount, a refused token, or a validator fault,
  which `authentication` answers in place before any route handler runs. Handling the path inside the MCP adapter
  instead would miss those in-place answers and would put an exception into the adapter's rule that it settles
  every deferred rejection. Without a configured `url`, the card's remote comes from the request's host,
  so `createServerCardHandler` keeps one serialized body and sends `Vary: Host, X-Forwarded-Proto`.

- **Per-call POST SSE streaming has a close-before-subscribe race.** A `tools/call` that opts into streaming
  (`Accept: text/event-stream`) gets an `IterableEventQueue` whose frames the adapter consumes via the event
  API (`on('data')` / `once('close')`), **not** `for await` — the async iterator does not terminate on
  `'close'`. The streaming tool handler is therefore dispatched inside a `setImmediate` (a _detached_,
  deferred task) so the adapter's consumer attaches **before** any frame is produced. Without the defer, a
  fast handler emits its final frame + `close` synchronously; the queue buffers `'data'` but not `'close'`,
  and the stream hangs. Any handler on this path must check `signal.aborted` first (cancellation can land
  before the deferred task runs).

- **Server→client requests are correlated across workers.** `serverRequests.ts` lets a streaming `tools/call`
  call _back_ into the client (`sampling/createMessage`, `elicitation/create`, `roots/list`) and await the
  reply. The request frame rides **the call's POST SSE stream**; the client's response is a _fresh POST_ that
  can land on **any worker**. The pending-promise registry is per-worker, so a response with no local match
  is fanned out over ITC (`MCP_CLIENT_RESPONSE`) and the worker holding the promise resolves it (mirrors
  `components/status/crossThread.ts`). Request ids are `srv-${randomUUID()}` — **not** a per-worker counter,
  which would collide on `(sessionId, id)` across workers and misroute responses. Methods are capability-gated
  (`METHOD_CAPABILITY`) against the client capabilities captured at `initialize`, and by elicitation mode and
  `sampling.tools` (`undeclaredRequestShape`, on the params as JSON will send them; `elicitation: {}` means form
  only, per 2025-11-25, and is stored as `{ form: {} }`); the registry is
  bounded (timeout + high-water-mark) so a non-responding client can't leak promises.

- **Session creation is bounded per client, not by what the client sends.** The application profile accepts
  anonymous `initialize`, and each session is a `system.mcp_session` row kept for the idle timeout. So
  `initialize` persists only the capability names `METHOD_CAPABILITY` gates on and the sub-capabilities in
  `GATED_CLIENT_SUBCAPABILITIES` (each as `{}`), never the client's object, and `tryAdmitInitialize` throttles creation per client identity — on by default, unlike the
  `tools/call` per-client bucket, because creation is what writes to disk. This bounds sessions created and
  then abandoned; a client that keeps N sessions alive pays a request per session per idle window, like any
  request flood. A fixed lifetime for anonymous sessions would bound that too, at the cost of breaking every
  long-lived anonymous client.

  The bucket is **per worker thread**, like every MCP rate limit (in-memory, not shared across workers):
  `initializePerSecond` and `initializeBurst` bound one worker. A client opening fresh connections that the OS
  spreads over the application profile's `threads.count` workers gets up to that many times the configured
  figure (5 per worker × 4 workers = 20 admitted at `initializeBurst: 5`); one reused connection stays on one
  worker and gets the configured figure, as does every client under Bun, where one worker serves the port
  (`server/DESIGN.md` "Under Bun, the main HTTP port is served by `node:http`"). Dividing the config by
  `threads.count` was rejected: it assumes an even spread, which the exclusive operations-API listener, macOS
  binds (`noReusePort`, `server/http.ts`) and Bun do not give, and it turns `initializeBurst: 50` into one token per worker at 32 threads, so a client reusing
  one connection would get a 429 on its second session.

- **A stateless application profile reads no state an earlier request wrote, so any node can answer (#4346).**
  `system.mcp_session` does not replicate, so behind DNS load balancing a request that moves to another node
  gets 404 for its session. With `mcp.application.stateless: true`, `initialize` writes no row and returns no
  `Mcp-Session-Id`, `handlePost` skips `loadSession` (a leftover session id is ignored, and any supported
  `MCP-Protocol-Version` is accepted), and GET and DELETE answer 405 `Allow: POST`. Everything that needs a
  session is off rather than node-local: no `listChanged`, `resources.subscribe` or `logging` in
  `STATELESS_SERVER_CAPABILITIES`; `SESSION_METHODS` answer -32601; a tool gets no `serverRequest`, since the
  client's reply is a fresh POST to any node; and `notifications/cancelled` is ignored, since without a session a
  request id does not identify one client's call. The session buckets bound one principal from one client
  identity instead (`tryAdmitStateless`; past 100,000 keys, 64 hashed overflow buckets keep the map bounded). Replicating the row instead was
  rejected: replication is asynchronous, so the request after `initialize` can reach a node the row has not; every
  request would write a replicated row (`touchSession`); and the subscription fences in `subscriptionState.ts`
  assume one owning node.

- **An `mcpTools` URL elicitation is the one throw answered with a JSON-RPC error (#4678).** `UrlElicitationRequiredError`
  (`elicitation.ts`) carries a brand (`Symbol.for`, since an application may load its own copy of the module);
  `makeCustomMethodHandler` rethrows it, and the transport validates it again, then replies with -32042 and
  `data.elicitations[]` (spec 2025-11-25) or with an `isError` result carrying the same links. It is the call's own
  reply, so nothing is kept between the call and the client's retry, and a stateless profile can send it. Which reply
  is `urlElicitationDelivery`. A session's declared `elicitation.url` decides, not its negotiated version;
  `mcp.application.urlElicitation: error` only fills
  in where capabilities are unknown, which is every stateless call, so it never overrides a client's declaration;
  `result` always sends the result. Always sending -32042 was rejected: the spec forbids a mode the client did not
  declare, and a client that lacks it drops the links with the error's `data`. Reading
  `_meta["io.modelcontextprotocol/clientCapabilities"]` was rejected too: that is the 2026-07-28 era (#1548), which
  must not emit -32042 and which Harper does not serve. There, URL mode is an `input_required` result whose
  `inputRequests` hold `elicitation/create` `{ mode: 'url', url, message }`, answered by a retry; the thrown error
  maps onto it with `elicitationId` as the key, and the tool re-checks its own state, so no `requestState` is needed.
  Harper sends no `notifications/elicitation/complete`, which needs a stream to the client and is gone in 2026-07-28.

- **Application tools must be rebuilt after JS resources register, not just on schema changes.** The
  application-profile tool scan (`registerApplicationTools`) runs at MCP component boot and on schema-change
  ITC events — both of which fire while the `@table` classes register, **before** the `jsResource` plugin
  registers the component's exported `class X extends tables.X` subclass. That subclass is the object the
  registry ends up holding (REST routes to it) and the only place author opt-ins (`static mcpTools`/
  `mcpPrompts`) live, so a scan that ran earlier sees only the base table class and misses them (#1448). The
  fix: `jsResource` fires `signalResourcesRegistered()` (a deliberately **local-only**, non-ITC signal in
  `utility/signalling.ts`, backed by `resourceHandler` in `server/itc/serverHandlers.js` — each worker
  registers its own JS resources, so the rebuild belongs in that worker) after registration; `listChanged`
  subscribes and re-runs the scan. Consequence: the verb tools (`create_*` etc.) now bind to the subclass and
  honor its `post`/`patch` overrides, matching REST — previously they bound to the base table class and
  silently bypassed those overrides. Advertised CRUD output schemas are still table-derived, so an overridden
  write verb whose return diverges from `{ id }`/`{ ok }`/`{ deleted }` advertises a subset shape (the in-use
  SDK tolerates supersets; tightening per-override envelopes is sibling-issue work — see the `tools/schemas/derive.ts`
  envelope note).

- **Row-backed resource subscriptions use the audit log.** `resources/subscribe` resolves the URI to a
  Resource and drives `Table.subscribe` off the audit-store `'committed'` path (same machinery as
  [Audit-store `'committed'` notification batching](../../resources/DESIGN.md#audit-store-committed-notification-batching-transactionbroadcastts)). The targeting is the subtle part:
  `getMatch` returns the matched Resource plus the remaining path on `relativeURL`, and `subscribeToResource`
  sets **both** `request.id` (the record key, or `undefined`) **and** `request.isCollection` from it. A record
  URI (`…/WorkItem/42`) watches that record; a collection URI (`…/WorkItem`, what `resources/list` advertises)
  watches the whole table. `new RequestTarget(path)` parses an id out of the path on its own, so _both_ fields
  must be overridden — otherwise a collection URI silently watches a phantom record named after the resource
  and receives nothing. `harper://*` pseudo-resources are **list-changed-only** (not row-backed). Subscriptions
  use `omitCurrent` (notify on change, not a retained snapshot — the notification just says "re-read this").

- **Custom resources subscribe through the read resolver (#3250).** `subscribeToResource` checks
  `matchCustomResource(profile, uri)` before the row-backed path, matching `readResource`. The author's method runs in a
  fresh user-carrying transaction and its iterable is consumed after commit, so generator methods (`application.ts`) and
  streams that cannot be released (`UnsubscribableError`) are refused. Custom values are opaque (never `acknowledge()`d)
  and share one idempotent release handle with row-backed streams, including on failed acquisition commits. A custom
  stream registers with `registerLiveSubscription` for identity lifetime only (token expiry, removed user or role;
  scoped tokens and the local principal are exempt); resource-level access changes after subscribe are the author's to
  enforce. Restore prunes custom URIs a worker cannot resolve, so upgrade all workers before declaring `subscribe`.

- **Subscription state is shared through the session row.** See [Persisted resource subscription state](#persisted-resource-subscription-state).
  A GET close drops resource iterators but leaves pending server requests alone; those use per-call POST streams.
  Session DELETE tears down both.

- **Origin is checked before authentication.** MCP 2025-11-25 requires 403 for a refused Origin, but Harper's
  `authentication` middleware answers some requests with 401 in place: every refused operations credential, and an
  authentication fault on either port (a non-base64 Basic value). So each profile registers
  `createOriginGuardMiddleware` `before: 'authentication'`: the application profile on its mount's route, the
  operations profile (Node) from the default chain, matching each method and path Fastify routes to the mount (HEAD,
  percent-decoding, an absolute-form target), because a mounted entry would strip the path Fastify routes on. That
  mount is registered literally (`:` doubled, `*` and `?` refused), so no route pattern can widen it past the guard. The operations routes also get an `onRequest` guard, for Bun and any chain without that middleware,
  where Fastify authenticates in `preValidation`. The adapter and transport repeat the check. Each 403 carries
  `Vary: Origin`, which `authentication` would otherwise have added.

- **A GET registers before it claims the subscription.** It sends its replay before that await, so a frame pushed
  during it cannot overtake the replay and be replayed again, and it answers 503 if a later GET superseded it then.
  A supersede closes the old queue with `close()`, not an emitted `'close'`, so a stream that attaches to it later
  still ends.

- **SSE resumability (`Last-Event-ID`).** Every GET-channel frame goes through `pushSessionFrame`, which
  assigns the id `<streamId>-<n>` and appends to the stream's bounded `replayBuffer`. `streamId` is random per
  GET, so ids never repeat in a session, even after a closed stream's entry is deleted or on another worker
  (MCP 2025-11-25). A superseding GET whose `Last-Event-ID` names the open stream continues it (id, numbers,
  buffer) and `replaySince` re-sends the frames after that id. Any other GET is a new stream with an empty
  buffer: MCP forbids replaying another stream's messages. Only the record holding the registry entry pushes: a
  continuing record shares the old one's buffer, so a producer that captured the old record would number twice.
  It also keeps the old record's list snapshots, which are what its client last saw, and a list refresh that awaited
  the user notifies through the record holding the entry, so a change made during a resume is still announced.

- **Test seams avoid loading thread/audit machinery in unit tests.** `_setSubscribeImplForTest`
  (`resources.ts`) and `_setItcForTest` (`serverRequests.ts`) inject fakes so the unit suite needn't spin up
  the audit log or ITC. Consequence: the subscribe **targeting** logic (`id`/`isCollection` derivation) is
  _bypassed_ by the seam and is therefore covered at the **integration** level (`integrationTests/mcp/sse-listchanged.test.ts` N3
  record / N4 collection), not in unit tests.

- **Application `allow`/`deny`/`generatedTools` filter at registry insertion, never at list time.**
  `buildApplicationTools` drops a rejected tool before `addTool`, and `tools/call` resolves through the same
  registry (`getTool`), so a filtered tool is neither listed nor callable. A list-only filter would advertise
  less than `tools/call` accepts (`integrationTests/mcp/application-tool-filter.test.ts`, harper#4345).

- **Discovery filtering must mirror dispatch's ORDER _and_ its name namespace.**
  `canRoleInvokeOperation` (`operationVisibility.ts`, shared by `tools/list` and the
  `harper://operations` catalog) answers only the role-level question; per-target schema/table
  checks still run at call time in `verifyPerms`. Three things it may **not** defer:

  1. **The `operations` allowlist.** `verifyOperationsAllowlist` runs _ahead of every privilege
     early-return_ in `verifyPerms` (harper#2176), super_user and structure_user included, so a
     helper that short-circuits on a privilege flag advertises tools that fail closed on call.
  2. **The `api_name` alias.** Dispatch tests the handler's canonical `api_name`, and nine ops are
     published under a different name — `create_schema`/`drop_schema` (handlers
     `createSchema`/`dropSchema`, api_names `create_database`/`drop_database`),
     `describe_database`→`describe_schema`, `search_by_id`→`search_by_hash`, and the legacy
     `add_`/`package_`/`deploy_custom_function_project` → `add_`/`package_`/`deploy_component`,
     `delete_records_before`→`delete_files_before`, `restore_backup_archive`→`restore_backup`. Matching the raw tool name disagrees in BOTH
     directions. The alias table is hand-maintained because `OPERATION_FUNCTION_MAP` pulls in the
     server and cannot be imported here; `unitTests/utility/operation_authorization.test.js` compares
     discovery with gate 1 for every dispatched operation, so a drift fails there. Discovery still
     advertises `get_backup`, `read_transaction_log` and `catchup` to a role that lists them, while
     dispatch refuses them (their registrations deliberately carry a `null` `api_name`).
  3. **`structure_user` is not one grant.** `STRUCTURE_USER_OPS` holds only the four
     table/attribute ops; create/drop schema-or-database needs `structure_user === true`, so an
     array grant (and `[]`, which is truthy) is denied for those four.

  Group names resolve through `_expandedOperations ?? expandOperationsPerms` because the allowlist
  stores groups (`read_only`, `standard_user`) that dispatch expands — a raw `includes`
  under-advertises every op a role holds only via a group.

  This is the class of code that goes stale silently: it was correct when written and was
  invalidated by a change in a _different_ file, with no test failure to announce it. It lives in
  one module for that reason — it was duplicated across the two surfaces, and keeping two copies in
  step is how the original bug survived. Whenever `verifyPerms`' ordering, the `api_name` table, or
  `STRUCTURE_USER_OPS` changes, re-check it.

- **Operations-profile iterable results are collected before `wrapToolResult`.** Operation handlers
  that return non-array iterables or async iterables (`read_audit_log`'s `groupRecordsInHistory`
  generator, `get_analytics`'s async-mapped `ExtendedIterable`, full-text `search_by_conditions`,
  and `search_by_id` / `search_by_hash`'s `getRecords` cursor) rely on the caller to drain them,
  because `wrapToolResult` uses synchronous `JSON.stringify` (`tools/results.ts`). In
  `makeOperationToolHandler` (`tools/operations.ts`), `collectIterableResult` drains any non-array,
  non-`Readable`, non-`ArrayBufferView` iterable via `for await` (wiring `.mapError` when present,
  awaiting element promises, and checking `context.signal`) up to `MAX_OPERATION_ITERABLE_ITEMS`
  (10,000 items) and `MAX_OPERATION_ITERABLE_BYTES` (10 MiB), enforced by
  `unitTests/components/mcp/tools/operations.test.js` and
  `integrationTests/mcp/operations-iterable-results.test.ts`.

- **Generated verb tools convert binary attributes themselves; Table must not.** The derived schemas advertise
  `Bytes`/`Blob` as base64 strings, while Table reads a string written to such an attribute as UTF-8, which REST
  clients and harper#5364's export rely on. So `tools/binary.ts` decodes only the paths `compileBase64Plan` finds in
  the inputSchema the tool lists (a request contract's input is the author's and gets no plan), and `PreparedResult`
  encodes `get_*`/`search_*` results by value, walking them the way `JSON.stringify` does so each `toJSON` runs once.
  Results with no binary are walked too, accepting a walk cheaper than the serialization after it, because a schema
  cannot say where an `Any` field or a relationship holds a Buffer.
  Blob content is bounded by `MAX_INLINE_BLOB_BYTES` per result: known sizes are checked before any read, then each
  Blob is read through `stream()` against the remaining budget, since `bytes()` reads a slice's whole backing file
  and an unfinished Blob's size is unknown. A `Bytes` primary key is advertised as a plain string, because Table
  stores a key as the string it is given and `loadRecord` refuses a byte-view id.

## Persisted resource subscription state

A successful subscription POST requires an acknowledgment that its URI generation is installed on the current GET.
[`subscriptionState.ts`](subscriptionState.ts) watches the existing, non-replicating `system.mcp_session`
row through `Table.subscribe`; it opens the watcher outside the request context before claiming a fresh
`streamToken`. No thread address or custom inter-thread command is persisted or sent.

Desired-state changes, token claims, and acknowledgments use the bounded storage lock in
[`session.ts`](session.ts). The lock covers state reads/writes and synchronous teardown of terminally rejected iterators;
resource installation and the 30-second acknowledgment wait happen outside it. An acknowledgment is valid only for the current
token, at a revision at least as new as the request. This permits coalescing and lets a reconnect
complete a waiting mutation without letting the old incarnation overwrite the new acknowledgment.
An unsubscribe whose durable removal commits before the GET closes succeeds once the owner token clears.
A superseded or unavailable GET returns 503 while the durable session exists; 404 means the session is absent.

Each URI has a generation. Timeout cleanup removes only that generation; a later retry survives it.
If cleanup cannot commit because storage is unavailable, the outcome remains ambiguous and the client must retry.
Waiting mutations are bounded to 100 per worker and 25 per session.
Tokens include Harper's existing process incarnation, so a token from an earlier process is never treated as a live GET. A worker killed within the current process can leave a token until reconnect; its requests wait for at most 30 seconds and return a retryable error.
A replacement iterator is installed before the previous one stops, so re-subscribe has no registration gap.
`addResourceSubscription` discards
an installation that finishes after its GET closes. Terminal rejections are removed from the durable
set, and a rejected replacement stops its prior iterator before acknowledgment. Each installation is bounded by the acknowledgment timeout; closing or timing out the GET releases reconciliation, and an iterator returned late is stopped by its original owner fence. Only URI generations present under the owner-claim lock are initial restore work: transient row-backed failures close the GET with retryable 503, retaining the URI, while custom-resource restore failures keep the GET open and stay sticky for that generation until same-URI re-subscribe or reconnect. A POST committed before the claim counts as restore work even while awaiting acknowledgment, so the new GET's grant can reject it. Later generations use live per-request error acknowledgments even while restore drains. Failed watchers close the GET so a client can reconnect rather than keep an inert stream.

Ordinary principals are reauthorized through the GET principal. Expiring ordinary credentials persist only their expiry; scoped-token principals persist their embedded role and expiry. Both use the existing pool with per-URI references. Reconstructed ordinary principals use the earlier POST/GET expiry, and permission refresh preserves the GET credential's expiry. Reconnect compares the GET scope once and caches each distinct stored grant comparison only for the initial restore. Unreferenced grants are pruned. Credentials and custom claims stay out of storage. Same-worker
requests retain their full principal during installation. Reconnect rejects expired entries; stored scoped grants require a scoped GET with the same username and role permissions (a newly issued token may expire later but cannot extend the stored grant). An ordinary GET prunes stored scoped entries while restoring valid ordinary entries. Explicit live POSTs still authorize with their own credential, including scoped POSTs onto an ordinary GET; notifications contain the URI, not record data. The notification callback closes the GET and its iterators on an update after either grant expires, including custom streams that do not enforce expiry themselves. Native table subscriptions may end at expiry before an update reaches that callback. Refreshing or reconnecting credentials does not extend an existing subscription; clients must re-subscribe with the replacement credential.

Activity-only session writes do not trigger reconciliation: the watcher compares the token and revision.
Native `Table.subscribe` enables auditing for a previously unaudited table, so opening a GET also makes
subsequent session touches audited when `logging.auditLog` was disabled. This trades that opt-out cost
for one authoritative row with the existing session TTL and non-replication rules.

Verification: [`subscriptionState.test.js`](../../unitTests/components/mcp/subscriptionState.test.js)
uses a real session table for installation, coalescing, timeout, ownership, and authorization cases.
[`sse-listchanged.test.ts`](../../integrationTests/mcp/sse-listchanged.test.ts) selects distinct workers
through their Unix socket mirrors and checks subscribe, reconnect, unsubscribe, and restoration after a process crash over HTTP.
