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

## Repository map

### Pro source folders

- **`bin/`** — CLI entry points. `harper.js` is the main executable; loads `cloneNode` if `HDB_LEADER_URL` is set; registers `analytics`, `licensing`, `replication` components.
- **`replication/`** — multi-node replication subsystem. **See [replication/DESIGN.md](replication/DESIGN.md)** for the section index. The big file is `replication/replicationConnection.ts` (2288 lines).
- **`cloneNode/`** — `cloneNode.ts` (~30KB). One-shot replication from a leader during init when `HDB_LEADER_URL` is set. Auth via cert or credentials. Tests: `integrationTests/cloneNode/`.
- **`licensing/`** — usage license validation and enforcement. `usageLicensing.ts` (lifecycle, usage aggregation) and `validation.ts` (EdDSA signature verification).
- **`analytics/`** — CPU profiling via Datadog pprof. `profile.ts` is the entry. **Not the same as core's `resources/analytics/`** (which records request-level telemetry).
- **`security/`** — Pro-specific cryptography: `certificate.ts` (TLS signing/validation), `sshKeyOperations.ts`, `keyService.ts` (JWT + private-key resolution). **Core PKI lives in [the root security directory](../security/)** — don't confuse them.
  - `sshKeyValidation.ts` decides which SSH keys and `Host`/`HostName` values `add_ssh_key`/`update_ssh_key` accept. It mirrors OpenSSH's own loader (`sshkey.c`) rather than Studio's client-side checks, so a change to what it refuses should be re-verified against real `ssh-keygen -y`/`ssh -G` — its unit tests do that wherever they exist, and CI's Ubuntu runners have them.
  - `sshKeyOperations.ts` owns each key's block in `<rootPath>/ssh/config`: the lines from `#<name>` through `# BEGIN harper ssh key <name>` … `# END harper ssh key <name>`. Nothing outside those lines is Harper's, and no operation infers where a block ends. The `#<name>` line stays so an earlier version, which finds blocks by that line alone, still works after a rollback: #910's parser reads the block and deletes it the way it always has, including any line a user put after `END` before the next section, since it doesn't recognize `END` as a boundary, and the regex earlier releases use treats the new format as it treats the old one. `unitTests/security/sshConfigEarlierParsers.mjs` freezes both parsers to prove it, so keep that property when changing the format. Blocks written before the markers are read as if marked, but only when their `IdentityFile` is exactly `<rootPath>/ssh/<name>.key`. Every key-file write and config write runs under `withSSHKeyLock`, core's cross-thread and cross-process file lock keyed on the ssh dir, with each operation's existence check inside it: add, update, delete, clone's partial-key removal, and the startup pass `migrateSSHConfigOnce` runs from replication's `startOnMainThread`. Config writes are atomic replacements. `known_hosts` writes are not under it yet (#722 (a)).

### Pro tests

- **`integrationTests/`** — end-to-end, runs full Harper instances. `run.mjs` is the custom test harness with shard support. Subdirs mirror source (`analytics/`, `cloneNode/`, `cluster/`, `licensing/`, `security/`).
- **`unitTests/`** — mocha unit tests (`npm run pro:test:unit`). `testUtils.js` (mock helpers, db reset), `setupTestApp.mjs` (in-memory app scaffold), `unitTestSetup.cjs` (env bootstrap required before ESM module load).
- **Restarting a node in an integration test**: never `restart` + poll for health. The operation returns immediately and the outgoing process keeps answering the operations socket while it tears down, so a health poll is satisfied by the node you just asked to die — the test then runs against a node that never restarted, and its writes can land in the shutdown window. Use `restartNode()` from `integrationTests/cluster/clusterShared.mjs`, which waits for the pid file to change, and pair it with `stopNodeProcess()` before `teardownHarper` (teardown only kills the child handle it spawned, which a restarted node no longer is).
- **Deploying a component by copying it and restarting HTTP workers**: `restart_service` answers when the rolling restart starts, and until its job completes the old workers keep serving the components they loaded, so the new component's routes answer 404. Use `restartHttpWorkers()` from `integrationTests/cluster/clusterShared.mjs`, which waits for the job.
- **Waiting for replication in an integration test**: never compare two nodes' `lastReceivedVersion` values. It is a per-(database, peer) _inbound_ watermark, so a source-side value and a receiver-side value are not the same measurement, and how far one link can advance depends on which origin logs that link carries — which no operation reports. (Comparing a receiver's watermark against a _target version_ is fine and is what `cloneNode/syncMonitor.ts` does with the leader's `last_updated_record`.) For peer-to-peer catch-up, poll your own records (count, tag, key) with `waitForCondition()` from `integrationTests/cluster/clusterShared.mjs`; it bounds the whole wait, handing the probe an AbortSignal that fires at the deadline, so a node that accepts the connection and never answers fails instead of hanging. `sendOperation(node, op, { signal })` takes that signal.

### Pro build and assets

- `build-tools/proPackage.mts` derives the Pro manifest and lock. `build-tools/build-pro.sh` produces the Pro tarball.
- `static/defaultConfig.yaml` is the Pro configuration template.

## Pro-specific conventions

- **Linter**: `oxlint --deny-warnings`, same as core.
- **Storage substrate**: same as core — RocksDB primary, LMDB available via `HARPER_STORAGE_ENGINE=lmdb`.
- **Documentation scope**: https://docs.harper.fast is authoritative for Harper mechanics. Pro docs describe Pro-only surface, not core behavior.
- **Patch releases**: a PR's milestone selects its earliest stable release line and newer minor lines of the same major; the **`patch`** label does not select backports. See [CONTRIBUTING.md](CONTRIBUTING.md) for backports.

---

## Cross-references

- **[DESIGN.md](DESIGN.md)** — Pro design-note index.
- **[AGENTS.md](../AGENTS.md)** — substrate architecture (Resources, Server, Components, Data Layer). Read first for substrate questions.
- **[DESIGN.md](../DESIGN.md)** — non-obvious internals (RecordObject prototype, getFromSource timing, blob orphan cleanup).
- **[resources/DESIGN.md](../resources/DESIGN.md)** — `Table.ts` and `Resource.ts` section indexes.
- **[server/DESIGN.md](../server/DESIGN.md)** — HTTP/WS/MQTT layer + middleware ordering.
- **[replication/DESIGN.md](replication/DESIGN.md)** — Pro replication subsystem.
- **[CONTRIBUTING.md](CONTRIBUTING.md)** — contribution and backport policy.
