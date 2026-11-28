# utility/ — Design notes

Cross-cutting helpers.

**Read this when:** touching `watchPath.ts` or anything that arms a native file watch, adding an interactive CLI prompt (`interactivePrompts.ts`), passing an object to `handleHDBError` (`errors/hdbError.ts`), comparing which file a log descriptor is on (`logging/`), changing `inspectForLog`'s sanitize walk (`logging/harper_logger.ts`), or minting times with `getNextMonotonicTime` (`lmdb/commonUtility.ts`), or writing an async loop over rows (`eventLoopBudget.ts`).

Index of every design note: [DESIGN.md](../DESIGN.md).

---

## Core runtime and product paths (`packageUtils.js`)

Core-owned files resolve from their runtime module tree, including lazy plugin URLs and the shared compiler-emitted `systemSchema.js` JSON asset. Package metadata, public relative-worker paths and compiled product startup keep their package owner. `packageUtils.test.js` and `typestrip-runtime.test.mjs` enforce these boundaries with standalone/embedded builds, real workers and one product CLI invocation.

`loadNativePackage(name)` retains ordinary `require(name)` resolution, including its missing-module error. A trusted entry filename as its second argument loads that file beside the installed package's exported manifest. HTTP uses this boundary lazily on Bun to bypass the builtin `ws` substitution; a missing installed package fails startup instead of falling back to that substitution.

Log rotation's deferred reconfiguration callback loads its runtime module synchronously through `loadRuntimeModule`, so teardown and installation cannot interleave across a cold import. Disabling rotation cannot be undone by an older callback resuming later.

## Every path handed to a native file watch must be canonicalized (`utility/watchPath.ts`)

libuv's Windows fs-event callback rebuilds each event's absolute path, expands it with
`GetLongPathNameW`, and asserts the expansion still starts with the directory it stored when the
watch was armed. An 8.3 short directory (`C:\Users\RUNNER~1\...`) never survives that comparison,
and libuv **aborts the process** rather than failing the watch — there is no JS-observable seam, so
`isWatcherExhaustionError`/polling recovery never runs (harper#2234).

The trap is that libuv only stores that directory for **file** targets, which reads as a narrow
surface until you follow chokidar: it opens a per-file `fs.watch` for every file it discovers inside
a watched tree, so one directory watch arms hundreds of file watches.

So `canonicalizeWatchPath` runs on every path before it reaches `fs.watch` (directly or through
chokidar), and returns `undefined` when it cannot establish the long form; `resolveWatchTarget` turns
that into `mustPoll`, and polling stats the file instead of arming a native watch. It resolves every
Windows path rather than only the ones that look short: `GetLongPathNameW`'s documentation is
explicit that a short name need not contain a tilde, so any spelling test leaves the abort reachable.
Plain `realpathSync` is not a substitute for the `.native` variant: it resolves symlinks but leaves
8.3 names intact — which also means Windows watch paths are symlink-resolved, matching what
`fs.watch` already does elsewhere by following a symlinked file to its target inode. A leaf that does
not exist yet resolves through its directory, because libuv stores and compares only the parent
directory of a file target.

New watch sites must go through it. As of this writing the sites are `components/EntryHandler.ts`,
`components/OptionsWatcher.ts`, `config/RootConfigWatcher.ts`, `security/keys.ts`,
`server/threads/manageThreads.js`, and `resources/blob.ts`. `fs.watchFile` (`utility/logging/readLog.ts`)
is stat polling with no fs-event handle and is outside this invariant.

Five of those six sites arm the watch through `guardedWatch()` (`utility/watcherFallback.ts`) rather
than calling `chokidar.watch`/`fs.watch` directly — it installs a process-level guard for a second,
unrelated failure (a watched path deleted out from under a non-persistent chokidar watcher raises an
unhandled async `EPERM`; see that file's header comment) but does no canonicalization of its own.
Every caller still resolves its own path first and passes the resolved path in, exactly as when they
called `chokidar.watch` directly, so the invariant holds through the wrapper. `utility/watcherFallback.ts`
itself is the one file that touches `chokidar` without canonicalizing — the watch-sites source scan
(`unitTests/utility/watchPath.test.js`) lists it as a native watch site (it does arm one) but exempts
it from the per-file canonicalization check, since canonicalizing is its callers' job, not its own —
the same relationship raw `chokidar.watch` has to the other five sites.

Two consequences worth knowing before adding a caller. `EntryHandler` is the one place where the
canonical path is load-bearing past the `fs.watch` call: chokidar's `ignored` predicate receives
absolute paths built from `cwd`, so its bases must be derived from the same spelling, while event
paths are relative to `cwd` and reads stay on the configured `component.directory`. And a watcher
that degrades to polling stays there for its lifetime, so a caller with no polling story of its own
(`resources/blob.ts`) needs one — there it polls `readMore` on the existing no-progress deadline.

## Interactive CLI prompts go through `utility/interactivePrompts.ts`

Every `@inquirer`-based one-shot prompt in the codebase (`bin/login.ts`, `bin/deploySetup.ts`, `utility/install/installer.ts`, `upgrade/upgradePrompt.ts`) calls the `prompts` object (or `promptYesNo`) exported from `utility/interactivePrompts.ts` — never `@inquirer/*` directly. Reuse that seam for any new `@inquirer`-style prompt rather than importing an `@inquirer` subpath yourself: it lazy-loads each prompt package on first real call (this module sits on the server boot path via `upgradePrompt`, so eager imports would cost every rolling-restart node), restores clean-exit-on-Ctrl-C (`ExitPromptError` → exit 130, not a logged stack), and disables the password prompt's plaintext-reveal keypress. `rawPromptsForTesting` is the underlying, pre-guard layer tests stub — `@inquirer/*` packages are real ES modules, so `require('@inquirer/input').default = stub` silently no-ops even through CJS interop. Out of scope: line-oriented REPLs like `bin/agentCli.ts`'s `readline.question` flow are a different interaction model and don't go through this seam.

## An HdbError's `message` is a string; the structured body is `http_resp_msg` (`utility/errors/hdbError.ts`)

`handleHDBError(new Error(), <object>, status)` is how a permission report or validation report becomes an error: the object is the response body. `serverErrorHandler` sends an object `http_resp_msg` verbatim, and the job worker (`server/jobs/jobProcess.ts`) records it as the job's `message`, which is what `get_job` answers a refused bulk load with. The constructor derives `message` from it — the `error` summary followed by the reasons the object lists, anything else through `inspectForLog`, which cannot throw and does not expose a nested Error's properties — because the logger, `String(error)` and `errorToString` (HTTP error bodies, replication replies) all need a string. A non-string `message` rendered as `Error: [object Object]`. Read the structure from `http_resp_msg`, never from `message`.

## Log-file identity is compared as BigInt (`utility/logging/logGenerationCoordinator.ts` `FileIdentity`)

Every `(dev, ino)` log rotation compares is read with `{ bigint: true }`: Windows reports a 64-bit file ID, and past 2^53 a Number rounds neighbouring files to one value, so a descriptor on an archived generation passes as live. Enforced by the `FileIdentity` type on every identity producer and on the coordinator's sink and announcement API, and by `unitTests/utility/logging/logFileIdentity.test.js`, which emulates such a volume.

## `inspectForLog` bounds its whole render and masks credential-shaped keys (`utility/logging/harper_logger.ts`)

One render is at most `MAX_LOG_RENDER_LENGTH` characters. Per-container and node limits multiply rather than add — 50k string leaves at the operation caller's `maxStringLength: 20000` rendered ~134M characters into one log entry — so the bound is cumulative, in two parts. The sanitize walk charges an estimated rendered length per entry and stops each open container with one "omitted" marker once it is spent: that is what bounds the work, because it runs before `util.inspect` builds anything. A final cut of the rendered string makes the length exact, because `util.inspect`'s layout and escaping are not predictable from the walk.

For the estimate to bound work, the walk must see exactly what `util.inspect` will print, in the order it prints it:

- A leaf whose size the walk cannot estimate (an Error's stack, an opaque built-in, a function) is rendered to text in the walk and charged exactly; a hook the leaf carries (Node's own Buffer hook aside) is resolved like an object's, below. An Error whose message alone exceeds what is left is rendered from its message, without materializing its stack.
- A leaf's or plain object's custom inspect hook, own or inherited, is called in the walk, where `util.inspect` would call it; its output replaces the value and is walked like any other. No clone carries a hook for `util.inspect` to run at render time. An inherited hook gets the sanitized clone as `this`, so its properties are walked first; when the output replaces them they are refunded to the render budget but counted against a separate cap (`MAX_DISCARDED_RENDER`); past it, a further such object prints as an omission while other fields keep rendering. Pre-existing gaps this walk does not close: an Array's, Map's or Set's own or inherited hook is never resolved, since those are cloned before any hook lookup; for a plain object, a non-enumerable own hook and an inherited hook behind a prototype with an accessor are not resolved either (a leaf's hook has neither restriction - see `leafInspectHook`). Such a value's entries render through the ordinary container/object walk (masked, not through its hook) instead.
- A container at the level where `util.inspect` collapses it to `[ClassName]` (the caller's `depth` + 1) is not enumerated, unless an inherited hook reads it; it prints `[ClassName]` even when empty. Nothing below that level is walked. A clone built at one depth stands in for its original only at that depth or deeper.
- Arrays, Maps and Sets are walked to the `maxArrayLength` `util.inspect` prints.
- A repeat reference to a walked container is charged again, since `util.inspect` prints a shared sub-object at every occurrence.

The walk masks the value of a data property or Map entry whose key (a symbol by its description) matches `CREDENTIAL_KEY_PATTERN`, the one list shared with the MCP audit log (`components/mcp/audit.ts`) — a new credential key shape goes there. It is a substring match, so `author` is masked too. Masking is structural: a custom inspect hook that returns a secret as a primitive renders it. `HdbError`'s report flattening (`messageText`) runs before `inspectForLog` and is not masked, because its values are validation reasons, often listed under a field named `password`.

Tests: the `inspectForLog` block in `unitTests/utility/logging/harper_logger.test.js`.

## A failed log append falls back to raw stdio (`utility/logging/harper_logger.ts` `logQueuedData`)

On a full volume every log statement is a crash point, so a refused append never throws (#847), and its fallback writes through `writeToStdioDirectly`, never `console`: `installStdioGuard` routes console output back into this logger when `logging.file` and `logging.console` are both on. Stated where `logQueuedData` catches the append.

## Local messages name the product through `PRODUCT_NAME` (`utility/packageUtils.js`)

Startup, install, restart, stop, upgrade and status messages about the local instance interpolate `PRODUCT_NAME`, the `productName` of the package.json `findPackageJson()` resolves — Harper's own, or Harper Pro's root manifest when core runs compiled under its `dist/core` (Harper Pro ships no other package.json on that path; its `unitTests/bin/productName.test.mjs` asserts both). Distributions brand these messages by declaring `productName`, never by rewriting core sources: Harper Pro's former build-time `s/Harper/Harper Pro/` stopped matching when `bin/` moved to TypeScript, and over the `.ts` sources it would also have put a space into the unquoted deploy multipart boundary. Messages about a remote target or Fabric, and identifiers such as that boundary, keep the literal "Harper".

## Logger status dispatch uses the active runtime facade

`logging/harper_logger.ts` routes `status()` through the runtime's existing public object: CommonJS `module.exports` or the native ESM default facade. Read the CJS object inside each call, after export assignment, so replaced log methods remain observable; source execution must not evaluate an unguarded `module`. Keep new status methods and the existing startup aliases on both facades. The logger completes initialization before status dispatch; `initLogSettings()` does not call `status()`. Enforced by the fresh-process source/compiled checks in `typestrip-runtime.test.mjs`.

## Local times are unique across threads (`utility/lmdb/commonUtility.ts` `getNextMonotonicTime`)

Every thread of a process mints from one clock word, a `SharedArrayBuffer` holding the bit pattern of the last time issued, advanced by compare-and-swap to `max(now, last + 1 ulp)`. Same-node writes with equal versions are treated as re-deliveries (`precedesExistingVersion`), and LMDB keys its audit log by that version, so two threads issuing one time would silently drop the second write. The word reaches workers through `setEnvironmentData` and the `monotonicClock` workerData provider in `server/threads/manageThreads.ts`. Environment data is inherited transitively, so only a thread lineage in which no ancestor loaded the module (never the case under Harper, whose `manageThreads.ts` loads it on the main thread) or another process has a clock of its own. Uniqueness is per process and per run, not across restarts or clock rollback. Enforced by `unitTests/utility/lmdb/monotonicTime.test.js` and `integrationTests/database/lmdb-concurrent-crdt-add.test.ts`.

The 60 s re-anchor and each issued time read `Date.now` and a bound `performance.now` captured when the module loads, never the live globals; so no test may replace either at a file's top level, before the module's first load. A test that stubs either across an await would otherwise skew every thread's write versions for up to a minute, and the ratchet keeps any time issued ahead: once that left LMDB versions 100+ ms ahead of `Date.now()`, so six out-of-order tests in a later file saw their "newer" writes as older (harper#4288). Enforced by the stubbed-timers case in `monotonicTime.test.js`.

## RocksDB arena size and flush policy stay rocksdb-js's unless configured (`utility/rocksMemoryConfig.ts`)

Harper sizes the block cache and the WriteBufferManager itself, but `storage.rocks.arenaBlockSize` and `storage.rocks.writeBufferManagerFlushPolicy` only forward an operator's value (the policy only while the WriteBufferManager is enabled): unset or malformed means the key is omitted, never replaced with a Harper default. rocksdb-js derives both from state Harper does not see — the automatic arena from the manager's budget when each column family opens, the policy from `writeBufferManagerAllowStall`, live (an `oldest` policy with stalls allowed can wedge on budget held by idle databases). The arena reaches every column family because `openRocksDatabase` is the one open path for Harper's stores; `bin/copyDb.ts` and `dataLayer/rocksdbBackup.ts` open their own handles and keep the automatic size. rocksdb-js keeps an explicit policy for the life of the process, so removing it from config needs a full restart, not a worker restart. Tests: `unitTests/utility/rocksMemoryConfig.test.js` (omission) and `unitTests/resources/rocksOpenConfig.test.js` (through the open path).

## The verification table is sized once, by main, before first use (`utility/rocksMemoryConfig.ts`)

rocksdb-js's verification table is one array per process, and once it has been used it rejects every `verificationTableEntries`, its current size included. So `sizeVerificationTable` in `resources/databases.ts` sets it on the main thread's first `openRocksDatabase` and workers never do: main uses its databases before it starts a worker, and a worker's set would throw. It is a `RocksDatabase.config` call of its own because native config skips the settings that follow a rejected one; only that rejection is caught. The size, `resolveVerificationTableEntries`, is two slots per record the startup threads (`plannedTableThreadCount` in `server/threads/workerPools.ts`) can cache, as a power of two, never below rocksdb-js's 131,072 and not grown past 1/64 of memory, because the table is zeroed in full at first use. It is an estimate taken at startup: threads started later are not counted. `storage.recordCacheSize` is one budget per thread because `PrimaryRocksDatabase` owns the thread's `LRFUExpirer`; weak-lru-cache's default expirer takes its size from the first cache the thread builds, lmdb's on an LMDB database. Tests: `unitTests/utility/rocksMemoryConfig.test.js` and `unitTests/resources/recordCacheSizing.test.js`.

## Async read loops pause on a shared time budget (`utility/eventLoopBudget.ts`)

An async read loop calls `EventLoopBudget.pause()` once per row and awaits the promise it returns only when one is returned: after `EVENT_LOOP_BUDGET_MS` of continuous work. Neither a turn per row (harper#3241: a `setImmediate` per row cost more than the row) nor none (operations-API reads hold the main thread, which also runs analytics and answers the metrics scrape). Synchronous iteration never pauses.

- **One reader per check phase.** Paused readers queue, and each `drain` resumes one and stamps `drainedAt`. A drain that resumed every waiter at once would either chain one budget per reader into one turn or, sharing one budget, hand it to the first waiter every turn.
- **The clock starts at a tracker's first check**, so a query that finishes within budget never pauses. A tracker first checked within budget of a drain inherits the drain's start; one first checked later gets its own budget, so a stage that starts after a drained run has spent its budget can extend that run by one budget. A loop that does heavy work before its first row (`PhysicalSort`, `PhysicalHashAggregate`) checks once before it and reads the clock after it (`pauseNow`), so its first emitted row sees that time. A tracker suspended on I/O or backpressure may pause once on resume. Readers that start in the same I/O phase each take a fresh budget before the first of them queues, so ten concurrent starters can hold that phase for ten budgets: the queue bounds only readers that have paused.
- **One check per row, at every stage, on every thread.** An iterable whose own iteration checks carries `CHECKS_BUDGET`, and the transforms, the count drain and the serializer skip their check on it; a wrapper that keeps every row on the checked path (`slice`, `mapError`, `distinctRecords`, `coverIndexEntries`) copies the mark. Off the main thread a tracker reads the clock on every 32nd check (`CHECKS_PER_CLOCK_READ`), so a worker's run can overrun the budget by 31 rows: one clock read per row cost about 4% of an indexed 100-row REST query in a worker, where the main thread's bound is the budget plus one row.
- **A pause defers the same row's work**, as the old per-row turn did, so results and order do not change. A site that reads through a range after a pause rechecks `getReadTransactionGuard` (the range's own guard runs only on `next()`) and a closed latch, its own and the search's (`closeScans`), since another iterator can keep the snapshot alive. `getRecords` reads each id through its transaction, which opens a new snapshot if the monitor released the old one, as between any two of its caller's reads (harper#4643). JSONStream stops when a flush finds the readable full, at its own pause or a producer's. Node issues `_read` once per demand, so one that arrives mid-read is replayed when that read ends (`readRequested`), and a rejected step (`STEP_FAILED`) skips the stop so its failure is thrown at once.
- **Not bounded**: single synchronous calls over every row — an in-memory sort, an AlaSQL pass, `Object.values` of the legacy merge map (`_simpleSQLQuery` uses `Object.keys` instead), MessagePack's or CBOR's encoding of a materialized array — GC, and loops that drain inside one `next()`: `scanRelated`'s relationship join and the hash join's build side (bounded only by the scan feeding it). Legacy SQL's concurrent `Promise.all` merge (`IN` lists) does not pause: interleaving it would reorder string-keyed rows.

Tests: `unitTests/utility/eventLoopBudget.test.js`, `unitTests/resources/searchEventLoopBudget.test.js` (Immediates attributed to the scan through an AsyncLocalStorage marker), the budget cases in `unitTests/server/serverHelpers/JSONStream.test.js`. Main-thread measurements: `benchmarks/ops-event-loop/`.
