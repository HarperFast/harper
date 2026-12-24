# Harper's native code

`native/` builds `harper.node`, the Node-API addon that carries Harper's native code. Each part is one
property of the addon's exports; today the only part is `uws`, a binding for the
[uWebSockets](https://github.com/uNetworking/uWebSockets) C++ HTTP and WebSocket server that serves
Harper's optional uWS backend (`http.domainSocketServer`, `HARPER_UWS_HTTP`).

The addon is not a package of its own. Each Harper release publishes one platform package per target,
`@harperfast/harper-<target>`, holding only `harper.node`, its LICENSE and NOTICE, at Harper's version;
`harper`, `@harperfast/harper` and `@harperfast/harper-pro` pin all of them exactly as optional
dependencies, and npm installs the one for the current platform:

| Platform | Architectures | Target                                      |
| -------- | ------------- | ------------------------------------------- |
| Linux    | x64, arm64    | `linux-<arch>-glibc` (glibc 2.31+), `-musl` |
| macOS    | x64, arm64    | `darwin-<arch>` (macOS 12+)                 |
| Windows  | x64           | `win32-x64`                                 |

The JavaScript ships inside Harper's own package (`lib/`, compiled into `dist/native/lib/`).
`lib/addon.ts` loads `harper.node`: a checkout's own build when `native/` sits beside `package.json`,
otherwise the platform package at exactly Harper's version. `lib/uws.ts` wraps the `uws` part. Where
the addon does not load, Harper serves HTTP with Node's server and logs one warning.

Because it is built on Node-API, one binary per platform loads on every supported Node.js major,
including pointer-compression builds.

## The uWS part

`lib/uws.ts` implements the part of the [uWebSockets.js](https://github.com/uNetworking/uWebSockets.js)
API that Harper uses, and adds a batched route mode and the PROXY protocol.

### API

The uWebSockets.js API, for a plain-HTTP app:

- `App(options)`, with `get`, `post`, `options`, `del`, `patch`, `put`, `head`, `connect`, `trace`, `any`,
  `ws`, `listen` (port, host and options forms), `listen_unix` and `close`.
- `HttpRequest`: `getUrl`, `getQuery`, `getMethod`, `getCaseSensitiveMethod`, `getHeader`,
  `getParameter` (by index or name), `forEach`, `getProxyHeader`.
- `HttpResponse`: `writeStatus`, `writeHeader`, `write`, `end`, `endWithoutBody`, `tryEnd`, `cork`,
  `close`, `onAborted`, `onData`, `onWritable`, `getRemoteAddress`, `getProxyHeader`, `getWriteOffset`,
  `pause`, `resume`, `upgrade`, `writeEarlyHints` (a 103 response before the status, with header lines the
  caller validated), and `getConnectionData` / `setConnectionData` (below).
- `WebSocket`: `send`, `end`, `close`, `ping`, `getBufferedAmount`, `getRemoteAddress`,
  `getUserData`.
- `us_listen_socket_close`, `us_socket_local_port`, `LIBUS_LISTEN_EXCLUSIVE_PORT`.

As in uWebSockets.js, an `HttpRequest` is valid only synchronously inside its handler, and a
response must not be used after it ends or aborts: both throw. `getMethod()` lowercases the method
in place, so call `getCaseSensitiveMethod()` first when you need both. The `context` an upgrade
handler receives upgrades only that handler's response. Closing a listen socket, or its app, twice is
a no-op, and `us_socket_local_port` throws once it is closed. A `tryEnd` `totalSize` of 0 means the
total a short response already sent, or else the chunk as the whole body. The chunk must fit its
`totalSize` and must not be empty (a
bodyless response, as for `HEAD`, ends with `endWithoutBody(totalSize)`), a response it left short
must be finished with `tryEnd` at the same `totalSize`, and an app cannot be changed from a
callback that its own `close()` runs, and no app can gain a route while uWebSockets dispatches a
request, which lasts until the route or upgrade handler returns and the promise reactions it queued
have run (add it from a later event loop turn); each throws otherwise.

The `ArrayBuffer` passed to a WebSocket `message` or `close` handler, or to an `onData` callback, is
a copy that stays intact after the call. uWebSockets.js lends its receive memory instead and detaches
the buffer when the call returns, so code that must run on both should copy any bytes it keeps, for
example with `buffer.slice(0)`.

### Differences from uWebSockets.js

- **No TLS.** There is no `SSLApp`, and `App()` throws when given key or certificate files.
  Terminate TLS in front of the server.
- **Not implemented:** HTTP/3, publish/subscribe (`subscribe`, `publish`, topics), WebSocket
  per-message deflate (only the `DISABLED` constant exists), `getProxiedRemoteAddress`, `addServerName`,
  `getRemoteAddressAsText`, `getParts`, and `setYield`.
- **PROXY protocol, as raw bytes.** `App({ proxyProtocol: true })` lets each connection begin with a
  PROXY protocol v1 line or v2 header, TLVs included: it is taken off the HTTP stream once, at the
  connection's start, and `getProxyHeader()` on the response, or on the request or upgrade request,
  returns a copy of its bytes (`undefined` when the connection sent none); every request on the
  connection sees the same header. Decoding is the caller's: Harper's `decodeProxyHeader`
  (`server/serverHelpers/proxyProtocol.ts`) reads both versions. A header that begins but cannot be
  framed (no CRLF within 108 bytes of `PROXY `, or a v2 version other than 2) closes the connection
  without a response. Only a listener that nothing but the fronting proxy can reach should accept it,
  since whatever reaches it can claim any client. An app without the option parses a PROXY line as a
  malformed request, as before. The request accessor throws once its response has closed or upgraded.
- **Batched routes.** `app.route(method, pattern, handler, options)` calls
  `handler(res, method, url, query, headers, remoteAddress)` with the request as plain values, so
  the handler may keep them past `await`. `headers` is a flat `[name, value, ...]` array, or with
  `{ headerBlock: true }` one `"name\0value\0..."` string; `{ remoteAddress: true }` adds the address
  bytes. `res.respond(statusAndHeaders, body)` and `res.respondHeaders(status, headers, body)` write
  a whole response in one native call.
- **Stricter HTTP/1.1 framing.** A request whose `Content-Length` is invalid, or whose final
  `Transfer-Encoding` is not exactly `chunked`, or names `chunked` earlier too, or which sends
  `Transfer-Encoding` more than once, gets a 400
  before any handler sees it. A chunk-size line with no
  digits, or ending in a bare LF, gets a 400 when it arrives, which can be after the handler ran.
  A chunked body's last `onData` call comes only after its trailer section, whose field lines must
  parse as headers do; a malformed one gets a 400 before that call. In uWebSockets.js the last call
  comes first.
- **Pause and timeouts.** `pause()` stops only reading, so a response goes on sending while its
  upload is paused. An upload paused when its response completes stays paused: that response's
  `pause()`, `resume()` and `close()` keep working until the body ends, and nothing else on it does. A connection closes 8 to 12 seconds after its client stops sending request bytes
  the server is reading, stops taking queued output, or leaves the connection idle between requests.
  A pending response whose output has all been sent stays open however long it waits, and so does an
  upload the app paused. An app given `keepAliveTimeout`, `headersTimeout` or `requestTimeout` (in
  milliseconds, as Node's `http.Server` takes them; an omitted one takes Node's default) times what it
  waits for from a client by those instead: a request's headers, and the whole request, must arrive
  within `headersTimeout` and `requestTimeout` of its start (the connection's open, or its first byte
  after the previous exchange), however slowly the bytes come and whether the app reads the body or
  not, and an idle connection closes `keepAliveTimeout` after its last exchange; 0 sets none. The
  connection closes within 4 seconds after a deadline falls, never before. Waiting on queued output
  keeps the rule above. A finished response still being sent outlives an upload that stopped, or a
  client that half-closed: the client gets all of it, and the connection then closes.
- **Pipelining.** A request that arrives while the one before it awaits its response is handled once
  that response completes, so responses go out in order, as Node's do; uWebSockets.js closes the
  connection instead. The server reads up to 64 KiB ahead of it, so it notices a client leaving.
- **`Connection: close`.** A request that lists `close` in any `Connection` field, in any case, or a
  response that writes `Connection: close` as a header, ends the connection after that response:
  whatever the client sent after the request is neither handled nor answered. Text given to
  `writeStatus` is not scanned for it, so pass `closeConnection` to `end` instead. Once the response
  has been sent, the server half-closes the connection and reads and drops what the client still
  sends until the client closes or 8 to 12 seconds pass, so the client can read the whole response.
- **`onWritable`.** The callback runs once the output the connection already had queued has been
  sent, and its return value is ignored. Its offset, like `getWriteOffset()`, counts the body bytes
  `tryEnd` has accepted, including any still queued, not the bytes the client has received: retry a
  `tryEnd` from that offset. `write()` does not advance it, so a chunked producer tracks its own
  progress.
- **Connection data.** `res.setConnectionData(object)` keeps a value with the connection: every later
  request on it, and its upgrade request, gets it from `res.getConnectionData()`. It is released when
  the connection closes or upgrades, so an upgrade handler that needs it passes it on in the
  WebSocket's user data.
- **`ping()`** throws a `RangeError` for a message over 125 bytes, which the client would refuse.
- **`end()`** throws a `RangeError` for a close code RFC 6455 section 7.4 does not permit in a Close frame (outside 1000–1014 except 1004–1006, and 3000–4999) or a close reason over 123 bytes.
- **A cut-off body after its response.** When the connection closes before a body ends whose response
  has already ended, its `onData` callback is called once more with an empty buffer, `isLast` false and
  a third argument, `aborted`, true. While the response is pending, `onAborted` reports the close
  instead.
- **Failed handlers.** Unlike uWebSockets.js, a route or upgrade handler that throws or returns a
  promise that rejects, or an `onData` or `onWritable` callback that throws, has a response it left
  pending closed; the error still reaches `uncaughtException` or `unhandledRejection`, even when the
  app handles the rejection elsewhere too, so return the handled promise rather than the original.

## Building from source

uWebSockets and uSockets are vendored under `deps/`. From a Harper checkout:

```bash
npm ci --ignore-scripts
npm run build:native
npm run test:native
```

Building needs node-gyp 13, which supports Node ^22.22.2, ^24.15.0 or >=26.0.0, and a C++20
compiler. Harper run from a checkout, and its tests, load the checkout's build
(`native/build/Release/harper.node`); without one, uWS is unavailable there.

`deps/VERSION` records the uWebSockets commit vendored and the patches in `deps/patches` applied to
it, which fix closing or upgrading a socket from inside its own callbacks or another socket's, pause and resume,
timeouts, pipelining, `Connection: close`, `App.close`, libuv refusing a socket, Unix socket paths too long for the platform, parts of
request framing, and frame the PROXY protocol at a connection's start. `sh scripts/updateUWebSockets.sh <tag or commit>` replaces `deps/` and
reapplies the patches; remove a patch once upstream carries its fix. CI also runs the tests under
AddressSanitizer with `scripts/asanTest.sh`, where reading a closed socket's state fails.

## Releasing

Nothing to do by hand: Harper's release (`.github/workflows/release.yaml`) builds every target with
`native-build.yml`, publishes the seven platform packages at the release's version, waits until npm
serves each, and only then publishes the packages that pin them. A release cannot publish them without
all seven (`.github/scripts/release-packages.sh verify`). Docker images take the addon from their own
build stage, since they are built before the release publishes to npm.

## License

Apache-2.0. uWebSockets and uSockets are Copyright Alex Hultman and contributors, also under
Apache-2.0; see [NOTICE](NOTICE).
