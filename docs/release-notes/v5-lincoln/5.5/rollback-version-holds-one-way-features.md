---
section: 'Upgrade Notes'
order: 20
---

### `rollbackVersion` Keeps One-Way Features Off Across an Upgrade

From this release, a feature that writes data the previous minor cannot read can be released behind a gate that you control. By default nothing changes: an upgrade and a new install both start with every feature of the new version on. To keep the way back open, set the new top-level `rollbackVersion` key to the version you are running before you upgrade, quoted, such as `rollbackVersion: '5.4'`. While it is set, gated features that arrive in a later version stay off and write nothing. The steps are: set the key, upgrade, verify, then run the new `activate_features` operation, which removes the key and turns those features on.

`activate_features` needs a `super_user`, acts on the node that receives it and never runs on a timer. It lists what it turned on and what needs a restart of the Harper process, and refuses with a `409` when an environment variable such as `HARPER_SET_CONFIG` sets the key. `get_status` with no `id` now returns `featureActivation`: the running version, the `rollbackVersion` in force and each gated feature with its state. A node with the key set says what it holds in one log line at every start. A value that is not a quoted version, such as an unquoted `5.10`, holds every gated feature off and is logged as an error. A feature's own configuration setting still wins in both directions.

Only a rollback to the previous minor is tested, and only gated features are covered. In 5.5 that is [analytics history](/reference/v5/analytics/overview#analyticshistory), and changes that ship without the gate still need the steps in these upgrade notes: for 5.5, [drain a node's replicas](/reference/v5/database/schema#replicaexpiration-and-replicarefreshfraction) before taking it back to 5.4 ([harper#5174](https://github.com/HarperFast/harper/issues/5174), [Upgrades and Rollback](/reference/v5/configuration/upgrades#feature-activation)).
