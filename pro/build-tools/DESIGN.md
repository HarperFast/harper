# build-tools/ — Design notes

Packaging and the published artifacts (npm tarball, Docker images).

Index of every design note: [DESIGN.md](../DESIGN.md).

---

## The release tarball bundles the locked JavaScript tree, never a host binary (`build-pro.sh`)

`build-pro.sh` packages through core's `core/build-tools/bundleDependencies.ts` (`prepare`, then `check` on the extracted archive), so the mechanism, its native guards and its archive checks are core's — see `core/build-tools/DESIGN.md`. harper-pro adds no policy of its own: core's unbundled list carries pro's two native production roots, `re2` and `@datadog/pprof`. pprof is caught only by the file scan, since it ships `.node` prebuilds without native metadata. A new native production dependency fails packaging with `Cannot bundle native or platform dependency` until its root joins that list in core. No shrinkwrap is published.

Packaging installs once, at the repository root, with `npm ci --ignore-scripts`, like core. The bundle is copied from `node_modules` and then checked by version, native metadata and native file signatures, not by content. Without the flag, any install script (`esbuild`'s or `re2`'s, for example) could rewrite a bundled package's JavaScript, and that edit would ship to every consumer undetected. The exit trap runs `npm rebuild re2` after the archive is final, or after a failure, because `re2.node` comes only from that script and the checkout's WAF and tests need it. Like core, packaging deletes `dist/` and stops on a compile error rather than shipping whatever `tsc` emitted.

A package harper-pro ships must not also be a devDependency. npm resolves the root's dev edge, so the lock (and the bundle copied from it) can hold a version the published declaration rejects; consumers then see `npm ls` fail with `ELSPROBLEMS invalid`. `proPackage.mts` drops a shipped package from the manifest’s devDependencies; `unitTests/build-tools/bundleDependencies.test.mjs` and `proPackage.test.mjs` check the manifest and lock.

**Reproducibility boundary.** Bundled JavaScript installs byte-identically on npm 10, 11 and 12 for dependency, tarball and global installs. These still float:

- the ranged transitives of every unbundled root: pro's `re2` (`node-gyp`, `nan`, `install-artifact-from-github`) and `@datadog/pprof` (`node-gyp-build`, `p-limit`, `pprof-format`, `source-map`, `delay`), and core's, such as `tar-stream`'s `streamx` and `argon2`'s `@phc/format`;
- the binary `re2` downloads at install;
- optional peers, including `uWebSockets.js`, which the images copy from the build stage;
- Studio, built from HarperFast/studio's `prod` branch at package time.

npm 12 skips dependency install scripts unless allowed. Without `--allow-scripts=re2` (global) or `allowScripts: { "re2": true }` (project), Harper Pro boots with the `waf` component failing to load. The Dockerfiles pass the flag; npm 10 ignores it and npm 11 warns about it.

`.github/workflows/npm-package.yaml` installs the Linux-built tarball on Linux (npm 10/11/12, x64 and arm64), macOS and Windows. Each leg runs `npm ci`, `installed` checks, `npm ls --all`, a byte comparison with the archive, native loads (both engines, `argon2`, `re2`, `@datadog/pprof`) and a booted global install. On npm 12 it also asserts the default policy still leaves `re2` unbuilt. Every image build runs the `installed` check against the checkout lock.

## pro/ builds, tests and packs in place (`proPackage.mts`, `build-pro.sh`)

pro/ lives inside the harper repository and builds with it: `npm run pro:build` runs harper's build, then `pro/tsconfig.json`, rooted at the repository, which emits core to `dist/` and pro to `dist/pro/`. pro's tests run from the root against that tree (`npm run pro:test:unit`, `pro:test:integration:*`, with `HARPER_INTEGRATION_TEST_INSTALL_SCRIPT=dist/pro/bin/harper.js`). There is one lockfile and one install: pro's own dependencies are root devDependencies, so harper's published dependencies do not change. `pro/package.pro.json` is pro's identity and publish declarations, not a `package.json`: as one it would make `pro/` its own package scope, and pro's `#src/*` test imports could not reach `../dist`.

`proPackage.mts` derives the `@harperfast/harper-pro` manifest and lock: harper's files, imports, exports and dependencies, plus pro's identity, its own runtime dependencies (which must match the root devDependencies spec for spec) and `pro/` files, and `harper.entry`. `build-pro.sh` installs once, builds, lays the package out with `proPackage.mts assemble`, and bundles and packs it through `build-tools/bundleDependencies.ts`.

The package's contract with its installs is `main` and `bin` (`dist/bin/harper.js`) and `exports['.']` (core's index); its other paths moved (`dist/core/x` → `dist/x`, `dist/replication/x` → `dist/pro/replication/x`). `dist/bin/harper.js` is core's entry, which does not register pro's built-in components, so core hands control to the entry its package manifest names (`harper.entry`, here `dist/pro/bin/harper.js`) when the distribution bin runs or is loaded by path (`bin/harper.ts`, `utility/packageUtils.js` `delegatedEntry`). A service definition, container entrypoint or launch script that recorded `dist/bin/harper.js` therefore still starts Harper with replication, licensing, analytics, key custody and the WAF. A named entry that is missing fails at start rather than starting core without them. pro's configuration template carries the built-in components' keys, which a fresh install needs for them to load. Core reads it where it read `static/defaultConfig.yaml`. The package manifest names it (`harper.defaultConfig`). The bin installs the native-addon guard and selects the distribution before loading the CLI or its logger, so a clone's `--rootpath` selects its config and log on first use. From the checkout, where the manifest is harper's, pro's entry names it instead (`HARPER_DEFAULT_CONFIG_FILE=@/pro/static/defaultConfig.yaml`). This selection precedes the first config or logger read.

Pro package assembly also installs the existing deprecated launcher at `dist/bin/harperdb.js` and Pro’s template at `static/defaultConfig.yaml`. Provisioning tools and service definitions may use those 5.4.2 paths directly.

## The default, `-pc` and GPU images run every process on jemalloc (`Dockerfile`, `Dockerfile-gpu`)

The run stages install the distro `libjemalloc2` and set `ENV LD_PRELOAD=libjemalloc.so.2`. The image owns the allocator because it owns the library file: an npm install of Harper has no such file, so neither core startup nor a Fabric setting can select it. Under glibc malloc, RocksDB's allocation pattern fragments the heap (RocksDB recommends jemalloc for this). Measured on 5.3.4 under a 3 GB cap, jemalloc held RSS 90 MiB lower, grew it 7.5 MiB/min instead of 13.2, and gave YCSB A 4.9% more throughput. glibc `MALLOC_ARENA_MAX=2` reached the same RSS at -8% throughput.

- **Default settings, no `MALLOC_CONF`.** The tuned variant tested (background thread, 1 s dirty decay, no muzzy) cost scan throughput (YCSB E -4.2%) and p99 latency (+7 ms).
- **The soname, not a path.** A preload name without a slash resolves through `ld.so.cache` to `/lib/<multiarch triplet>/`, so one value serves amd64 and arm64.
- **Runtime only.** The `ENV` is the run stage's last step before `VOLUME`, so the pnpm, npm and `-pc` native-swap steps run on glibc and the build does not depend on the allocator; everything the container runs (Harper, its `npm`/`git` children, `docker exec` tools) gets jemalloc. Preloading only the `harper` process would not narrow that: its children inherit the environment.
- **The build proves the binding.** A preload the loader cannot resolve only prints a warning, and the process then runs on glibc. The step right after the `ENV` fails the build unless the image's own `node` binds `malloc` to libjemalloc (traced with `LD_DEBUG=bindings` to a file, so `node` must also exit 0) and `harper version` runs under the preload. A PR that touches a Dockerfile builds the default image on amd64 (`npm-package.yaml`, `docker-image`); `-pc`, arm64 and GPU build only at release (`publish-docker.yaml`, native amd64 and arm64 runners, GPU amd64 only), so check those with a local build before merging.
- **`-pc` needs no change of its own.** It is this `Dockerfile` with `RUN_IMAGE=harperfast/node-pointer-compression`, whose final stage is `node:<major>` (Debian trixie), so `build-tools/node-pointer-compression.Dockerfile` stays allocator-free.
- **OpenShift stays on glibc.** UBI10's repositories (BaseOS, AppStream, CodeReady Builder) ship no jemalloc, and EPEL would break certification.
- **Opt-out:** `-e LD_PRELOAD=`. A deployment that sets `LD_PRELOAD` for its own library replaces jemalloc; it must list `libjemalloc.so.2` too to keep it. Host-manager's `MALLOC_ARENA_MAX` is a no-op under jemalloc.

## Production dist emit

harper-pro's `tsconfig.json` compiles `core/**` into `dist/core` itself, so core's own `npm run build` never runs in a harper-pro build. `npm run build` therefore calls core's `build-tools/build-dist.mjs --project tsconfig.json`, which emits comment-free JS with non-Latin-1 literals escaped and fails if any non-Latin-1 char remains in `dist/**/*.js`. Why that matters (V8 keeps every loaded module's source on each thread's heap, as UTF-16 if one char is above `0xFF`) is in [core/build-tools/DESIGN.md](../core/build-tools/DESIGN.md#emitted-dist-js-is-comment-free-and-latin-1-build-toolsbuild-distmjs). `build-pro.sh` must not tolerate a failed build, or that check stops guarding the package. `npm run build:watch` is plain `tsc --watch` and keeps comments.

The root `tsconfig.json` extends `core/tsconfig.json` because core's source assumes the `lib`, target and module settings that file declares. A copied `lib` list falls behind what core's source uses, and a release commit moves the `core` pointer with no CI before it reaches `main`. Set only what is Pro's own there: inputs, emit settings (`noEmit: false`, since core's config sets it to `true`), the path alias and the strictness of Pro's own sources.
