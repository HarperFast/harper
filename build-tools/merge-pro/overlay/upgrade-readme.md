### Upgrading

Stop Harper before replacing the package: `harper stop`, `npm install -g --allow-scripts=re2 @harperfast/harper-pro`, then `harper start`. An upgrade from a release whose package still has a `dist/core/` directory moves files inside the package, so a node still running the earlier release cannot restart itself onto the new one: the `restart` operation then logs `Cannot find module '…/dist/core/…'` and the node exits. Start it again with `harper start` (after `harper stop` if any of its processes remain); it comes up on the new release.
