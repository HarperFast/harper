# Harper's native code

`native/` builds `harper.node`, the Node-API addon that carries Harper's native code. Each part is one
property of the addon's exports:

- `uws`, a binding for the [uWebSockets](https://github.com/uNetworking/uWebSockets) C++ HTTP and
  WebSocket server that serves Harper's optional uWS backend (`http.domainSocketServer`,
  `HARPER_UWS_HTTP`).
- `compaction`, which tells a RocksDB compaction when it may remove one of Harper's primary records.

Loading the addon starts neither part. uWS goes on a thread's event loop when that thread imports
`lib/uws.ts`, so a thread that loads the addon only to open a database gets no libuv handle from it and
leaves nothing for the event loop to call once the thread has ended and the runtime has unloaded the addon.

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
otherwise the platform package at exactly Harper's version. `lib/uws.ts` wraps the `uws` part and
`lib/compaction.ts` the `compaction` part. Where the addon does not load, Harper serves HTTP with Node's
server and logs one warning.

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
- **A cut-off body after its response.** When the connection closes before a body ends whose response
  has already ended, its `onData` callback is called once more with an empty buffer, `isLast` false and
  a third argument, `aborted`, true. While the response is pending, `onAborted` reports the close
  instead.
- **Failed handlers.** Unlike uWebSockets.js, a route or upgrade handler that throws or returns a
  promise that rejects, or an `onData` or `onWritable` callback that throws, has a response it left
  pending closed; the error still reaches `uncaughtException` or `unhandledRejection`, even when the
  app handles the rejection elsewhere too, so return the handled promise rather than the original.

## The compaction part

RocksDB can drop a record while it compacts the file that holds it, if something tells it which
records are dead. `lib/compaction.ts` provides that for Harper's primary records: a C function that
[rocksdb-js](https://github.com/HarperFast/rocksdb-js) calls on its compaction threads, and that
returns the time after which a record may be removed.

Harper opens every table's primary store with its own filter (`openPrimaryRocksStore` in
`resources/databases.ts`) and sets the filter's rules from the table (`applyRecordFilterRules` in
`resources/Table.ts`). The table's cleanup scan is what turns the expiration rule on, once the thread has
loaded its components, so the rule is off until the first scan after a start. The `compactionFilter: { native }` open option comes with
[rocksdb-js#1268](https://github.com/HarperFast/rocksdb-js/pull/1268). The rocksdb-js Harper pins does
not have it yet and ignores the option, so until the pin moves no compaction calls the function.
`unitTests/resources/recordFilterCompaction.test.js` runs real compactions and skips on a rocksdb-js
that ignores the option; `benchmarks/compaction-filter/run.mjs` measures the cost per compacted key.

```ts
import { createRecordFilter, setRecordFilterRules, stopRecordFilterExpiration } from './lib/compaction.ts';

const filter = createRecordFilter(databasePath, storeName);
RocksDatabase.open(databasePath, { name: storeName, compactionFilter: { native: filter } });
setRecordFilterRules(filter, {
	expiration: { graceMs: 60_000 },
	tombstone: { retentionMs: 3 * 24 * 60 * 60 * 1000 },
});
// later, before the table gets its first index
stopRecordFilterExpiration(filter);
```

- `createRecordFilter(databasePath, storeName)` returns the filter of that store. Every thread gets the
  same filter for the same path and name, because rocksdb-js refuses a column family two different
  ones. It starts with no rule, so it removes nothing, and it is never freed. The first call throws
  when `harper.node` does not load or was built before this part existed: importing the module loads
  nothing.
- `setRecordFilterRules(filter, rules)` sets the rules for every thread, and for compactions that are
  already running. The tombstone rule is replaced, and is off when left out. The expiration rule's
  grace is only ever raised: every thread sets it from its own copy of the table's definition, and one
  that still holds an older, shorter eviction time must not shorten it. A shorter grace applies from
  the next start. Each duration must be a finite number of milliseconds, 0 or more, and an unknown
  rule or option throws.
- `stopRecordFilterExpiration(filter)` turns the expiration rule off for the rest of the process.
  `setRecordFilterRules` cannot turn it back on, so a thread that has not yet seen the table's new
  index cannot undo it.
- `resetRecordFilterExpiration(databasePath)` turns the expiration rule off for every store of that
  database until rules are set again. Harper calls it on every open of a database: the filters outlive
  every handle, and a restore can put other files at the same path.
- `recordFilterState(filter)` returns the rules in effect, whether expiration was stopped, and
  `lowestGraceMs`: the shortest grace the expiration rule ever had in this process, which is the first.
- `recordFilterAddress(filter)` returns the address rocksdb-js receives.
- `removableAfter(filter, key, value)` makes the call rocksdb-js makes and returns its answer: a time
  in milliseconds since the epoch, or `Infinity` for a value that is kept. It is for tests and
  diagnostics.
- `recordHeader()` returns the header constants the function was compiled with.

### What a filter removes

The function reads the header `resources/RecordEncoder.ts` writes before each RocksDB primary record
([storage-format.md](../storage-format.md)) and returns the time after which the row may be removed.
rocksdb-js removes the row when that time is before its cutoff for the compaction: the current time,
or the time the oldest open snapshot was taken if that is earlier.

| Row                                         | Rule         | Removable after         |
| ------------------------------------------- | ------------ | ----------------------- |
| A deleted record: its body is a single null | `tombstone`  | `version + retentionMs` |
| Any other row that carries an expiry        | `expiration` | `expiresAt + graceMs`   |

A deleted record is judged by the `tombstone` rule only, so an expiry it carries cannot end its
retention early. It is recognised by its body, which also covers rows written before the `NULL_RECORD`
flag existed.

Every other value is kept (the function returns infinity):

- A row whose version is before 2017, or more than a day after the time it would become removable.
  rocksdb-js removes a row only once that time has passed, so every removed row's version is a time
  Harper could have written, no later than a day past the clock. The function reads no clock.
- A value that does not start with a version and the header's tag byte, a header cut short or with no
  body after it, or a `NULL_RECORD` flag on a row whose body is not null.
- A row that is not a deleted record and whose expiry is not finite or is before the epoch.
- A row whose key is a symbol: Harper keeps rows of its own under such keys in a table's store. A
  binary key that begins with the same byte (`0x02`) is kept too.
- A row that carries any flag outside `recordHeader().REMOVABLE_FLAGS`. Removing a key is all a
  compaction does, so rows Harper has to clean up itself stay for its cleanup scan: a row with blobs
  (`HAS_BLOBS`) owns files, a `REPLICA` is turned back into a stub, `INVALIDATED` and `EVICTED` rows
  direct a read to the record's source, and a row with audit references
  (`HAS_ADDITIONAL_AUDIT_REFS`) can hold the boundary of a copied delete or the receipt of a
  replicated write, which replication checks later writes against. A flag a later Harper adds is
  kept as well, until it is added to that list.

### What the caller must guarantee

- Every value in the store was written with the header. A value written without one that happens to
  begin with the same bytes cannot be told apart from a row, and a database migrated by an earlier
  Harper can hold such values. So a primary store opens with its filter only in a database whose
  catalog carries `RECORD_HEADERS_KEY` (`resources/databases.ts`). Harper writes that key on a
  database before its first table, and `copyDb` writes it on its target, which gets the header on
  every record (the oldest version the header can carry for a source record that had none). Every
  other database, and a restore's proof copy, opens with `compactionFilter: {}`.
  `unitTests/perFileDatabaseTeardown.js` fails a unit test file that leaves a primary value without
  the header in a stamped database it created.
- Removing the key is the whole cleanup while the `expiration` rule is on. Harper turns it on only for
  a table that is set up to expire records (a TTL or an `@expiresAt` field) and has no index of any
  kind and no source: an index entry would be left without its row, and a
  caching table's cleanup leaves a row alone while a fetch from the source holds the record's lock,
  which a compaction cannot see.
- `graceMs` is the table's eviction time in milliseconds (a table's `eviction` is in seconds), and
  `retentionMs` the audit retention: the two horizons Harper's own cleanup scan uses. Once a deleted
  record's row is gone, an older write from a peer that never saw the deletion recreates the record.
- Stopping the expiration rule does not reach a compaction that is already running: it can still
  remove a row it was told had expired, one whose expiry plus `lowestGraceMs` was before the stop.
  Before the backfill of a new index writes its first entry, Harper stops the rule, writes each such
  row again unchanged, and flushes (`_rewriteRowsCompactionMayRemove` in `resources/Table.ts`).
  rocksdb-js applies a removal as a delete at the row's own sequence number, which the newer write is
  above, so the row stays for the cleanup scan to evict together with its index entries. The rebuild
  of a full-text index waits for the same pass before it scans the table.

### The contract with rocksdb-js

`src/compaction/rocksdb_js_record_filter.h` declares the struct the filter's address points to, and the
Node-API type tag on the value that carries it. A rocksdb-js release that takes a filter has its own copy of those declarations;
neither addon links against the other. Only raw bytes cross the call. The struct never changes and
neither it nor the rules behind it are freed; the rules are atomics the function reads on every call.

The contract puts these on the rocksdb-js release that takes a filter. None is in the rocksdb-js
Harper pins, so check each against that release's copy of the header before Harper opens a database
with a filter:

- It keeps `harper.node` loaded, since a compaction can run after every thread that loaded the addon
  has exited.
- It applies a removal as a RocksDB delete at the record's own sequence number, so an older version of
  the key in a lower level stays hidden.
- It stops a removed record from being served from a cache: Harper opens its primary stores with
  rocksdb-js's record cache on, which trusts the verification table.

`src/compaction/record_filter.h` repeats the header constants of `resources/RecordEncoder.ts`.
`unitTests/resources/recordFilterHeader.test.js` reads that file and fails when a constant differs,
without needing the addon built. `test/compaction.test.mts` compares the constants the addon was
compiled with, and checks the function's answers for rows that `RecordEncoder` encodes; it runs when
`native/` changes.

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
