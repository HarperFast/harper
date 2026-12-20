---
section: 'Upgrade Notes'
order: 20
---

### One-Way Features Wait for Activation After an Upgrade

From this release, a feature that writes data the previous minor cannot read can be released behind an activation gate. A node upgraded in place keeps such features off, so none of them writes anything, until a `super_user` runs the new `activate_features` operation on it. Upgrading and giving up the rollback are now two separate steps, and the second is yours to take. A new install has every feature on from the start. If it cannot write its activation record, it logs an error. If the record is still missing at the next start, those features are off until `activate_features` is run.

`get_status` with no `id` now returns `featureActivation`: the running version, the node's activated version and each of Harper's gated features with its state. A node with features waiting says so in one log line at every start. `activate_features` acts on the node that receives it, never runs on a timer, and lists what it turned on and what needs a restart of the Harper process. A feature's own configuration setting still wins over activation in both directions.

The guarantee is one minor back, and only for features released behind the gate. No feature of 5.5 is behind it yet, and changes that ship without it still need the steps in these upgrade notes: for 5.5, [drain a node's replicas](/reference/v5/database/schema#replicaexpiration-and-replicarefreshfraction) before taking it back to 5.4 ([harper#5174](https://github.com/HarperFast/harper/issues/5174), [Upgrades and Rollback](/reference/v5/configuration/upgrades#feature-activation)).
