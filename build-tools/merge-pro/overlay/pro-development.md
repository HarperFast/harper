# Developing Harper Pro

The Apache-2.0 Harper runtime lives at the repository root. Harper Pro adds replication, licensing, clone bootstrap, key custody, analytics and the WAF under `pro/`, covered by the [Elastic License 2.0](LICENSE.md). Pro can use core internals. Core relies only on its own modules and the entry and registrations supplied by its distribution.

Run these commands from the repository root. One install uses the root lockfile.

```bash
npm ci
npm run pro:build                 # core to dist/, Pro to dist/pro/
npm run pro:typecheck
npm run pro:test:unit
npm run pro:test:integration:cluster
npm run pro:test:integration:non-cluster
npm run pro:package
npm run check:pro-boundary
npm run check:harper-pack         # check the core package with dist/pro/ present
```

The root lint and formatting scripts cover both products. The `pro:cluster:*` scripts refer to compose files absent from this checkout. From a VS Code extension host, unset `ELECTRON_RUN_AS_NODE` when building or testing so Node loads the native profiling module for its own ABI.

See the [root development guide](../AGENTS.md) for Resources, storage, transactions, security and protocols. A cross-cutting change belongs in one PR. The directory map below uses paths relative to `pro/` unless it links to the repository root.
