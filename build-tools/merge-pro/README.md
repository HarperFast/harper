# merge-pro: merge HarperFast/harper-pro into this repository under `pro/`

`merge-pro.mts` builds a branch of HarperFast/harper with HarperFast/harper-pro merged under `pro/`. It starts from fresh clones of both repositories at one branch name, so the same run works for `main` and for a release line such as `v5.4`. Nothing is pushed.

```sh
pip install git-filter-repo          # or: brew install git-filter-repo; or set GIT_FILTER_REPO
node build-tools/merge-pro/merge-pro.mts --branch main --work /tmp/merge-pro
# optional: --harper-ref <sha> --pro-ref <sha> to pin the inputs, --out-branch <name>,
#           --harper-url / --pro-url to read from mirrors, --force to reuse --work
cd /tmp/merge-pro/harper && git log --oneline --first-parent -12
```

It needs Node 22.18 or later (the scripts are type-stripped `.mts`), `git`, `git-filter-repo`, and npm registry access (one `npm install --package-lock-only` and one `npm ci`). Run it from a checkout whose `node_modules` is installed: it imports `typescript` and `yaml`. The output checkout is installed with `--ignore-scripts`; run `npm rebuild re2` there before pro's tests (the WAF needs it), as pro's unit-test workflow does.

## What the branch contains

1. **Add the harper-pro merge script**: this directory, so the branch carries the tool that built it.
2. **Merge harper-pro `<branch>` into pro/**: harper-pro's history, rewritten by `git filter-repo --to-subdirectory-filter pro`, merged with `--allow-unrelated-histories`. The `core` submodule and `pro/.gitmodules` are dropped, since this repository's root is what `pro/core` was. In commit messages, `#N`, `GH-N` and `owner/repo#N` become `harper-pro#N` / `repo#N`, which GitHub does not link. Pushed into harper, the originals would attach to unrelated harper issues, and `Fixes #N` would close one on merge. Contents, authors and dates are unchanged. Signatures are not kept, because rewritten commits cannot keep them. The merge commit's message records both input SHAs.
3. **Rewrite harper-pro's paths to core and to the build**: `relocate.mts`. A relative reference from `pro/` into core (module specifiers, `require.resolve`, `import.meta.resolve`, `new URL(…, import.meta.url)`, triple-slash and tsconfig paths) names the file at the root. A path into the build follows the one build: core at `dist/`, pro at `dist/pro/`. That covers `join(<a directory known relative to the file>, …)` paths and the `@/dist/…` built-in registrations. Tests' `#src/core/x` and `#src/x` become `#src/x` and `#src/pro/x`, through the root's imports map. A rewritten relative target must exist. `pro/scripts/patch-release.js` is left as it is: it drives the two-repository release, and the single release flow replaces it.
4. **One manifest and lockfile at the root; pro keeps a package template**: `pro/package.json` becomes `pro/package.pro.json`, holding pro's identity, its runtime dependencies and the files it adds. Pro's dependencies are installed as root devDependencies, and pro's scripts become root `pro:*` scripts. The root lock is seeded from harper-pro's lock for pro-only packages before npm re-locks it. That keeps their versions and makes reruns repeatable.
5. **Build, test and package pro in place**: one build from the root (`npm run pro:build`) emits core to `dist/` and pro to `dist/pro/`. Pro's tests run from the root against that tree. `pro/build-tools/proPackage.mts` derives `@harperfast/harper-pro`'s manifest and lock, and lays the package out. The package keeps its contract: `main` and `bin` are `dist/bin/harper.js`, and `exports['.']` is core's index. When `dist/bin/harper.js` runs as the process entry and the package manifest names `harper.entry`, core hands control to that module. Pro's manifest names `dist/pro/bin/harper.js`, and harper's names none. Core reads the configuration template's path from `HARPER_DEFAULT_CONFIG_FILE`, which pro's entry sets. Why: `pro/build-tools/DESIGN.md` after the merge (`overlay/build-design.md` here).
6. **Check that harper neither imports nor packages pro**: `build-tools/check-pro-boundary.mts` and `check-harper-pack.mts`, run in the lint workflow and by harper's `build.sh`.
7. **Keep harper's repository-wide checks to harper's tree**: the design-doc check and the watch-site audit skip `pro/`.
8. **Move harper-pro's workflows**: `.github/workflows/pro-*`, transformed by `workflows.mts`. Six are dropped. The seven release-path workflows stay in `pro/.github/workflows`, where Actions does not run them, rewritten in place, until one release flow covers both packages. The commit message lists each with its reason, and an unclassified workflow stops the run.
9. **State which directories are under which license**: README, AGENTS.md, pro/AGENTS.md.
10. **Tell operators to stop Harper Pro before upgrading it in place**: an Upgrade Notes fragment in pro's release notes for the release the branch builds (a `vX.Y` branch's own minor, else the highest), and an Upgrading section in pro's README, the package's README. Installing the package under a running node of a release with `dist/core/`, then calling the `restart` operation, exits that node; a plain start recovers it. The text names no release, so it serves 5.5 and the first merged 5.4 patch.
11. **Format what the follow-up commits changed**: prettier. For imported scripts, the script checks that only layout and commas changed.

## How it adapts to another branch, and where it stops

Steps edit by program. An edit whose anchor is missing or ambiguous stops the run with `port this step`. A file the overlay replaces outright (`overlay/manifest.json`) must still hash to the original it was written against. A dependency that pro and harper declare at different specs stops the run, and so does a nested `pro/node_modules` entry. These stops are the review points when the script is first run against a release line: port the step, then rerun from fresh clones.

`overlay/` holds the new files, grouped by the step that copies them. After the cutover, this directory can go.
