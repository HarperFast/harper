### Upgrading

Stop Harper before replacing the package: `harper stop`, `npm install -g --allow-scripts=re2 @harperfast/harper-pro`, then `harper start`. Upgrading from a release whose package still has a `dist/core/` directory moves files inside the package, so a node that is still running the earlier release cannot restart itself onto the new one: after installing under a running node, use a plain `harper start` rather than the `restart` operation, which exits with `Cannot find module '…/dist/core/…'`. A plain start recovers such a node.
