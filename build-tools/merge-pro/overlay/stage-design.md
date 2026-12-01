## pro/ builds, tests and packs in a staged harper-pro layout (`stage.mts`, `build-pro.sh`)

pro/ lives inside the harper repository, but the published `@harperfast/harper-pro` keeps the layout it had when core was the `core` submodule: core's files under `core/`, pro's at the top, `dist/core/**` beside `dist/replication/**`, and pro's unit tests import `#src/core/*`. The two layouts are inverted (a reference to core reads `../../utility/x` here and `../core/utility/x` there), so `stage.mts` rebuilds the old one in the gitignored `/pro-stage/`:

- the repository minus `pro/`, under `core/`;
- `pro/` at the top, with every relative module specifier, `new URL(…, import.meta.url)`, triple-slash path and tsconfig path that leaves `pro/` moved back under `core/` (`build-tools/moduleSpecifiers.mts`, the inverse of the rewrite the merge applied);
- a `package.json` and `package-lock.json` derived from the two manifests and the one root lock;
- a `node_modules` of links into the root install, plus `harper` → the stage, which is what pro's `harper: file:.` devDependency resolved to.

pro's own scripts (build, typecheck, unit and integration tests, bundle, pack) run inside it unchanged: `npm run pro -- <script>` from the root, or `npm run pro:package` for the release archive. Edit `pro/`, never the stage: each run rewrites what changed and deletes what it staged last time that no longer exists. Path strings that are not module references (`join(__dirname, '../core/…')`, a cwd-relative `core/package.json`) are not moved; they are only read inside the stage, where they are right, so write new ones in the stage's terms.

The stage manifest is `pro/package.json` plus harper's dependencies, optional dependencies and overrides. It refuses a dependency pro redeclares, and drops a shipped package from devDependencies (npm resolves the dev edge, so the lock and the bundle copied from it could hold a version the published declaration rejects: `ELSPROBLEMS invalid` for consumers). The stage lock is the root lock with pro's identity and declarations on its root entry and the workspace entries removed. It fails if npm nested a pro dependency under `pro/node_modules`, a copy the bundler cannot see.
