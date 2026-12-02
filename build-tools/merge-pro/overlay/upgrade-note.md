---
section: 'Upgrade Notes'
order: 5
---

### Stop Harper Pro Before Upgrading It in Place

From this release, `@harperfast/harper-pro` is built from the harper repository, and the files inside the package moved: core's compiled files are under `dist/` instead of `dist/core/`, and Harper Pro's are under `dist/pro/`. The `harper` command, `dist/bin/harper.js` and the package's main export are unchanged, so service definitions and scripts that start Harper keep working.

Stop each node before you install the new package over an earlier release: `harper stop`, then `npm install -g --allow-scripts=re2 @harperfast/harper-pro`, then `harper start`. Do not install the new package under a running node and then call the `restart` operation: the node is still running the earlier release, which loads files from the old locations while it restarts, logs `Cannot find module '…/dist/core/…'` and exits. If that happens, start it again with `harper start` (run `harper stop` first if any of its processes are still running), or let your service manager start it: it comes up on the new release and catches up with the cluster through replication. Container images replace the whole install, so they are not affected. This applies to every upgrade from a release whose package still has a `dist/core/` directory.
