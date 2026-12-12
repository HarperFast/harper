# @harperfast/uws

A Node-API binding for the [uWebSockets](https://github.com/uNetworking/uWebSockets) C++ HTTP and
WebSocket server. It implements the part of the [uWebSockets.js](https://github.com/uNetworking/uWebSockets.js)
API that [Harper](https://github.com/HarperFast/harper) uses, so uWebSockets.js code that keeps to
that part runs on it unchanged, and adds a batched route mode.

Because it is built on Node-API, one binary per platform loads on every supported Node.js major,
including pointer-compression builds, and it installs from npm like any other package.

```js
const uWS = require('@harperfast/uws');

uWS
	.App()
	.get('/*', (res, req) => {
		res.end(`Hello from ${req.getUrl()}`);
	})
	.ws('/ws', {
		message: (ws, message, isBinary) => ws.send(message, isBinary),
	})
	.listen(9001, (listenSocket) => {
		if (listenSocket) console.log('Listening on port 9001');
	});
```

## Platforms

Prebuilt for Node.js 22.18+ and 24+:

| Platform | Architectures | Package                                                        |
| -------- | ------------- | -------------------------------------------------------------- |
| Linux    | x64, arm64    | `@harperfast/uws-linux-<arch>-glibc` (glibc 2.31+) and `-musl` |
| macOS    | x64, arm64    | `@harperfast/uws-darwin-<arch>` (macOS 12+)                    |
| Windows  | x64           | `@harperfast/uws-win32-x64`                                    |

npm installs only the package for the current platform. Elsewhere, build from source (below).

## API

The uWebSockets.js API, for a plain-HTTP app:

- `App()`, with `get`, `post`, `options`, `del`, `patch`, `put`, `head`, `connect`, `trace`, `any`,
  `ws`, `listen` (port, host and options forms), `listen_unix` and `close`.
- `HttpRequest`: `getUrl`, `getQuery`, `getMethod`, `getCaseSensitiveMethod`, `getHeader`,
  `getParameter` (by index or name), `forEach`.
- `HttpResponse`: `writeStatus`, `writeHeader`, `write`, `end`, `endWithoutBody`, `tryEnd`, `cork`,
  `close`, `onAborted`, `onData`, `onWritable`, `getRemoteAddress`, `getWriteOffset`, `pause`,
  `resume`, `upgrade`.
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
  per-message deflate (only the `DISABLED` constant exists), the PROXY protocol (a connection that opens
  with a PROXY header never reaches a handler, and there is no `getProxiedRemoteAddress`), `addServerName`,
  `getRemoteAddressAsText`, `getParts`, and `setYield`.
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
  parse as headers do; a malformed one gets a 400 before that call. Before 0.1.1, as in
  uWebSockets.js, the last call came first.
- **Pause and timeouts.** `pause()` stops only reading, so a response goes on sending while its
  upload is paused. A connection closes 8 to 12 seconds after its client stops sending request bytes
  the server is reading, stops taking queued output, or leaves the connection idle between requests.
  A pending response whose output has all been sent stays open however long it waits, and so does an
  upload the app paused. A finished response still being sent outlives an upload that stopped, or a
  client that half-closed: the client gets all of it, and the connection then closes.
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
- **`ping()`** throws a `RangeError` for a message over 125 bytes, which the client would refuse.
- **A cut-off body after its response.** When the connection closes before a body ends whose response
  has already ended, its `onData` callback is called once more with an empty buffer, `isLast` false and
  a third argument, `aborted`, true. While the response is pending, `onAborted` reports the close
  instead.
- **Failed handlers.** Unlike uWebSockets.js, a route or upgrade handler that throws or returns a
  promise that rejects, or an `onData` or `onWritable` callback that throws, has a response it left
  pending closed; the error still reaches `uncaughtException` or `unhandledRejection`, even when the
  app handles the rejection elsewhere too, so return the handled promise rather than the original.

## Building from source

The source lives in [Harper's repository](https://github.com/HarperFast/harper/tree/main/native/uws),
with uWebSockets and uSockets vendored under `deps/`. From a Harper checkout:

```bash
npm ci --ignore-scripts
npm run build:uws
npm run test:uws
```

Building needs node-gyp 13, which supports Node ^22.22.2, ^24.15.0 or >=26.0.0, and a C++20
compiler. The tests load the checkout's own build through the `uws-checkout` condition; an installed
package loads only the platform package its version pins.

`deps/VERSION` records the uWebSockets commit vendored and the patches in `deps/patches` applied to
it, which fix closing or upgrading a socket from inside its own callbacks or another socket's, pause and resume,
timeouts, `Connection: close`, `App.close`, libuv refusing a socket, Unix socket paths too long for the platform, and parts of
request framing. `sh scripts/updateUWebSockets.sh <tag or commit>` replaces `deps/` and
reapplies the patches; remove a patch once upstream carries its fix. CI also runs the tests under
AddressSanitizer with `scripts/asanTest.sh`, where reading a closed socket's state fails.

## Releasing

1. In a pull request, raise `version` in `native/uws/package.json`. Harper's CI refuses a pull request
   that ships, under a published version, other files than the commit that version was built from.
2. After it merges, run the **Publish uWS binding** workflow on `main`. It builds and tests every
   target, publishes the platform packages and then this package under a temporary dist-tag,
   installs the release from the registry on every platform, then moves `latest` and tags the commit
   `uws-v<version>`. If a run fails after publishing anything, re-run its failed jobs rather than
   starting another: a new run builds the newest commit of `main`, and each archive records the
   commit it was built from, so its bytes differ from what is already published.

The workflow authenticates with npm trusted publishing, which npm adds only to a package that
exists. Before the first release that ships a new package name (a new target, say), publish a
placeholder under that name by hand: a `package.json` holding only the name and version `0.0.0`,
with `npm publish --access public`. Then, within two days of the release, trust
`uws-publish.yml` in the `uws-npm` environment for it on npmjs.com, with both **Allow npm publish**
and **Allow npm dist-tag** set (without the first, npm allows only staged publishes, and the workflow
publishes directly): a trusted publisher that has not published within two days expires.

## License

Apache-2.0. uWebSockets and uSockets are Copyright Alex Hultman and contributors, also under
Apache-2.0; see [NOTICE](NOTICE).
