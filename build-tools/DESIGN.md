# build-tools/ — Design notes

Packaging and the published artifacts (npm dependency bundle, Docker image), plus Harper's local lint rules.

**Read this when:** touching dependency bundling, `build.sh`, the `Dockerfile` or `oxlint-plugin-harper.mjs`.

Index of every design note: [DESIGN.md](../DESIGN.md).

---

## Release dependencies are bundled without host binaries (`bundleDependencies.ts`)

`build.sh` installs the repository lock with `npm ci`, builds Harper and Studio, and stages npm's own source-file selection. Only the staged manifest declares `bundleDependencies`; a root `npm pack` remains a source package and cannot capture the development dependency tree. `prepareBundle` copies the locked, production-reachable JavaScript closure at its original nested/hoisted paths, leaving development-only entries behind. Existing destinations must carry this preparer's ownership marker before they can be cleared. npm 10/11's array and npm 12's name-keyed pack output are both accepted. `checkBundle` validates both the stage and the extracted final archive against the checkout's lock, including copied dependency declarations and peer optionality. The tarball moves from staging to its release filename only after validation; rebuilding removes an older release archive first. `bundleDependencies.test.mjs` covers a real pack → consumer install → offline `npm ci`, nested copies, native rejection and deliberate version/declaration corruption.

The local development Harper peer is a self-link for the integration framework, not a production dependency. Staging removes its framework-scoped override along with `devDependencies`; otherwise `$harper` would reference a removed declaration. Archive inspection rejects that leftover override, and the staging regression verifies that unrelated overrides survive.

Native-containing roots remain ordinary dependencies with exact versions from the lock in the release manifest. Rewriting a non-registry source spec is rejected rather than changing the package's provenance. This includes JavaScript wrappers (`msgpackr`, `cbor-x`, `structon`) and the Bare-runtime optional trees of `tar-fs` and `tar-stream`. `ws` also stays external with its optional native `bufferutil` accelerator so consumers can override the transport independently; optional-only peers are not followed by the bundle planner. Shared direct packages (`@harperfast/extended-iterable`, `ordered-binary`, `weak-lru-cache`) also stay unbundled. The locked storage engines must still declare every module in the alignment contract; declaration changes fail packaging and require updating that contract. Installation checks compare the resolution paths of the storage engines' shared iterables/encoder modules with Harper's, including a consumer layout where npm hoists native roots out of Harper's directory. Negative fixtures reject nested and linked private encoder copies. `SKIP` itself is already a global Symbol; duplicate module copies do not create distinct sentinels.

The same helper supports harper-pro’s `re2` and `@datadog/pprof` native roots as ordinary exact-pinned dependencies. Both are in the one lock now, as root devDependencies (pro’s dependencies are installed with harper’s), never harper dependencies, so these exclusions do not change core’s bundle. New pro-only native roots require an explicit policy update here rather than a separate copier or CLI policy parameter.

The bundle must be closed over declared dependencies and optional dependencies, including foreign-platform lock records. Optional-only peers remain externally supplied, even when the development lock contains them, as with `node-fetch`'s optional `encoding` peer. Required type-package dependencies still belong to the closure. Native selectors, install-phase lifecycle hooks, Bare addons, `binding.gyp`, native file extensions and ELF/Mach-O/PE signatures fail preparation or archive inspection. PE detection follows the executable header, so text beginning with `MZ` is permitted. A new native transitive therefore fails packaging instead of silently shipping a host binary. Add its containing root to the unbundled policy deliberately.

Copied manifests omit only unused optional `react-native-fs` edges and optional-peer-only `utf-8-validate` references. Explicit producers are preserved and can fail the native guard. Shared children survive because reachability is computed after cutting those declarations. This replaces shrinkwrap pruning: the omitted edges are absent from the bundled manifests themselves, so npm does not reintroduce the React Native tree. AlaSQL, the only package that declared that optional dependency, is gone, so the React Native rule can be retired.

The Docker image uses a normal global tarball install. Bundled JavaScript versions stay fixed on npm 10, 11 and 12, but **the unbundled native subtrees and externally supplied peers can still resolve ranged transitives**; exact root pins do not make the entire image reproducible. A consumer's conflicting dependencies/overrides can also split shared unbundled modules, which the installation checker reports. Bundled CVE fixes require a Harper lock update and release; rebuilding an unchanged tarball keeps the same JavaScript bytes. Bundles are not deduplicated with the consumer's packages.

The PR-gated consumer matrix installs the Linux-produced archive on Linux/npm 10, 11 and 12 and Windows/npm 11, runs consumer `npm ci`, verifies the bundle and module resolution, opens both engines and checks filtering, then tests a global install. Docker smoke repeats the installed-version/resolution checks against the source lock on the image's platform; nightly downstream application tests use the same artifact.

## The published image runs `tini -g` as PID 1, not Harper (`Dockerfile`)

Harper used to be PID 1 in the published image. It is now started under `tini -g`, and that is
user-visible in four ways worth knowing before changing the entrypoint:

- **The restart watchdog depends on it.** `bin/restartExitWatchdog.ts` refuses to arm when
  `process.pid <= 1`, and the SIGKILL it delivers would be ignored by PID 1 anyway (the kernel
  drops unhandled signals to the init process). Harper being a _child_ is what makes a wedged
  restart teardown forcibly exit rather than hang until the orchestrator's own timeout.
- **`-g` forwards `docker stop`'s SIGTERM to Harper's process group**, not just Harper. This reaches
  descendants a component spawns in-group — they now receive SIGTERM directly instead of only seeing
  their parent go away — and is the boundary most likely to change behaviour for such a component. It
  does **not** reach Harper-managed subprocesses: `utility/processManagement/processManagement.js`
  forks them `detached: true`, which `setsid()`s them into their own group and session, so tini's
  group signal never arrives.
- **`docker exec … ps` and anything keying off PID 1** now sees `tini`, not `node`.
- **`docker run --init` nests a second init** above `tini`. Harmless, but redundant.

Volumes written by older PID-1 images stay compatible: `utility/processManagement` treats a pid
file naming PID 1 as stale when PID 1 is an init process, so a container restarted onto such a
volume does not refuse to start on a "still running" pid that is now `tini`.

## `build.sh` packages only a clean, error-free build (`build.sh`)

`build.sh` deletes `dist/` and stops when `npm run build` fails, so `npm run package` stops at a type error, and with it the release workflow, `npm-package-app-e2e` and the Docker image. It used to run `npm run build || true`. `tsc` emits even while reporting errors, so a failed build was still packaged, and a stale `dist/` could hide a declaration file the compiler had stopped emitting. TypeScript 6.0+ did exactly that for `dist/resources/Table.d.ts` until #2904 gave `makeTable()` an explicit public type. A local `npm run package` over a tree with type errors now fails instead of packaging; fix the error rather than restoring the tolerance.

## Emitted `dist/` JS is comment-free and Latin-1 (`build-tools/build-dist.mjs`)

V8 keeps the full source text of every loaded module on the heap of every thread (Node hands CJS
source to V8 as a heap string, and V8 needs it for lazy compilation and `Function.prototype.toString`),
and it stores the whole file as UTF-16 when a single char is above `0xFF`. Before this build, 224
loaded files held a `—` or `→` (almost always in a comment), which doubled their storage: module
source was 20.6 MB of a 58 MB idle worker heap, 14.3 MB of it in those files.

So `npm run build` emits JS with `removeComments` and a TypeScript `after` transformer that
re-creates any string or untagged template literal containing non-Latin-1 text as a synthesized
node, which the printer escapes (`—`) instead of copying the original text. Doing this in the
emitter rather than as a text rewrite keeps evaluated values exact (identity escapes, surrogate
pairs, interpolations) and lets source maps describe the final text. Declarations come from a
second, declaration-only pass so `.d.ts` keep their JSDoc. The build then fails if any non-Latin-1
char is left in `dist/**/*.js` — a tagged template is deliberately left untouched because its tag can
read `.raw`, so that is the case that would trip it.

`npm run build:watch` is plain `tsc --watch`: comments and non-Latin-1 text stay, which only costs
memory on a development box. harper-pro compiles core into its own `dist/core`, so it runs this
script with `--project tsconfig.json` rather than core's build.

## Integration tests never assert the literal `true` (`build-tools/oxlint-plugin-harper.mjs`)

`harper/no-literal-true-assertion` (an oxlint JS plugin, enabled for `integrationTests/**` in `.oxlintrc.json`) rejects `ok(true, …)` and every other `node:assert` truthiness call whose argument is the literal `true`, resolving import aliases, destructuring and `t.assert` through scope. A probe asserts what it observed, or it is not a test: a print-only step goes in `after()`. oxlint ships JS plugins as alpha, so `unitTests/build-tools/oxlintPluginHarper.test.mjs` runs the pinned oxlint with the real config against fixtures: a bump that breaks loading fails `lint:required`, and one that loads but stops reporting fails that test.
