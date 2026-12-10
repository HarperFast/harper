# @harperfast/uws

A Node-API binding for the [uWebSockets](https://github.com/uNetworking/uWebSockets) C++ HTTP and
WebSocket server. It implements the part of the [uWebSockets.js](https://github.com/uNetworking/uWebSockets.js)
API that [Harper](https://github.com/HarperFast/harper) uses, so code written for uWebSockets.js
runs on it unchanged, and adds a batched route mode.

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
a no-op, and `us_socket_local_port` throws once it is closed. A `totalSize` of 0 makes the `tryEnd`
chunk the whole body. Otherwise the chunk must fit its `totalSize` and must not be empty (a
bodyless response, as for `HEAD`, ends with `endWithoutBody(totalSize)`), a response it left short
must be finished with `tryEnd` at the same `totalSize`, and an app cannot be changed from a
callback that its own `close()` runs; each throws otherwise.

The `ArrayBuffer` passed to a WebSocket `message` or `close` handler, or to an `onData` callback, is
a copy that stays intact after the call. uWebSockets.js lends its receive memory instead and detaches
the buffer when the call returns, so code that must run on both should copy any bytes it keeps, for
example with `buffer.slice(0)`.

### Differences from uWebSockets.js

- **No TLS.** There is no `SSLApp`, and `App()` throws when given key or certificate files.
  Terminate TLS in front of the server.
- **Not implemented:** HTTP/3, publish/subscribe (`subscribe`, `publish`, topics), WebSocket
  per-message deflate (only the `DISABLED` constant exists), `addServerName`,
  `getRemoteAddressAsText`, `getProxiedRemoteAddress`, `getParts`, and `setYield`.
- **Batched routes.** `app.route(method, pattern, handler, options)` calls
  `handler(res, method, url, query, headers, remoteAddress)` with the request as plain values, so
  the handler may keep them past `await`. `headers` is a flat `[name, value, ...]` array, or with
  `{ headerBlock: true }` one `"name\0value\0..."` string; `{ remoteAddress: true }` adds the address
  bytes. `res.respond(statusAndHeaders, body)` and `res.respondHeaders(status, headers, body)` write
  a whole response in one native call.
- **Failed handlers.** Unlike uWebSockets.js, a route or upgrade handler that throws, or returns a
  promise that rejects, has a response it left pending closed; the error still reaches
  `uncaughtException` or `unhandledRejection`.
- **`tryEnd(body, 0)`** takes the total a short response already sent, or else `body` as the whole
  response.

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

## Releasing

1. In a pull request, raise `version` in `native/uws/package.json`. Harper's CI refuses a pull request
   that ships, under a published version, other files than the commit that version was built from.
2. After it merges, run the **Publish uWS binding** workflow on `main`. It builds and tests every
   target, publishes the platform packages and then this package under a temporary dist-tag,
   installs the release from the registry on every platform, then moves `latest` and tags the commit
   `uws-v<version>`.

The workflow authenticates with npm trusted publishing, which npm adds only to a package that
exists, so a new package name (a new target, say) is published once by hand: run **Unit Test** on
the commit with **Run workflow**, publish the archive its run keeps with `npm publish <archive>
--access public`, and push `uws-v<version>` at that commit. Then trust `uws-publish.yml` in the
`uws-npm` environment for it, with **Allow npm dist-tag** set on npmjs.com, within two days of its
next workflow release: a trusted publisher that has not published by then expires.

## License

Apache-2.0. uWebSockets and uSockets are Copyright Alex Hultman and contributors, also under
Apache-2.0; see [NOTICE](NOTICE).
