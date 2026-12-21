---
title: Upgrades and Rollback
sidebar_position: 50
sidebar_label: 'Upgrades and Rollback'
---

# Upgrades and Rollback

Harper is upgraded in place: install the new version and start it on the same root directory. This page covers what a start on another version does, how to go back one minor, and how to keep that way back open across an upgrade with the `rollbackVersion` setting.

## Upgrading in Place

On every start Harper compares the version that last ran on the data with its own. When its own version is newer, it runs any upgrade steps for the versions in between and records the new version. It does not ask for confirmation, so an unattended start (a service manager, a container) completes the upgrade on its own.

## Rolling Back One Minor

Starting an older minor on data that a newer minor has run needs confirmation, because the older version may meet data it does not expect:

- In a terminal, Harper asks before it continues.
- Without a terminal, set `CONFIRM_DOWNGRADE=yes` in the environment or pass `--CONFIRM_DOWNGRADE=yes`. Without either, Harper exits with a message that names the setting.

Starting an older patch of the same minor needs no confirmation. Harper refuses to start on data from a newer major version.

A rollback is only as safe as what the newer version wrote. To keep the newer version's one-way features off until you decide, set [`rollbackVersion`](#feature-activation) before you upgrade.

Before rolling back, read the upgrade notes of the release you are leaving. They list what that release changed that an older version cannot read, and what to do first. Going from v5.5.0 back to 5.4, [drain the node's replicas](../database/schema.md#replicaexpiration-and-replicarefreshfraction) first: 5.5 stores a deadline with each local replica that 5.4 misreads.

## Feature Activation

<VersionBadge version="v5.5.0" />

Some features write data that the previous minor cannot read. Once such a feature has written, the node cannot go back to that minor, or goes back without that data. By default an upgrade turns every feature of the new version on, for an in-place upgrade and a new install alike.

To keep the way back open, tell Harper which version you want to be able to return to, before you upgrade. The top-level `rollbackVersion` setting names it. While it is set, a _gated_ feature (one released behind this setting because it cannot be rolled back) that arrives in a later version stays off:

1. **Set the key.** On the version you are running, add `rollbackVersion` to `harper-config.yaml`, naming that version.
2. **Upgrade.** Install the new version and start it. It runs with its gated features off, and says so in its log.
3. **Verify.** Run it for as long as you need to trust it. No gated feature has written, so none of them stands in the way of [rolling back](#rolling-back-one-minor). What the release changed outside the gate still applies.
4. **Activate.** Run [`activate_features`](#activating). It removes the setting, and the features it held turn on. For those features, this is the step that cannot be undone.

### Setting `rollbackVersion`

```yaml
rollbackVersion: '5.4'
```

The value is a quoted `major.minor`. A full version such as `'5.4.6'` is read as its `major.minor`, because a patch release never adds a gated feature.

**Quote it.** YAML and JSON both read an unquoted `5.10` as the number 5.1, which names another release. Harper never guesses what a number meant: any value that is not a string naming a version is [invalid](#values), and an invalid value holds every gated feature off.

Where it can be set:

- **The configuration file**, by hand. A version before v5.5.0 does not know the key and ignores it, so on one you set it here or in one of the variables below.
- **[`set_configuration`](../operations-api/operations.md#set_configuration)** with `"rollbackVersion": "5.4"`, from v5.5.0. It refuses a value that is not a version, with a `400`, and writes the file to storage before it answers. `"rollbackVersion": null` clears it for the next start. It writes only the configuration file: while `HARPER_SET_CONFIG` or `HARPER_CONFIG` also sets the key, the variable's value is the one the next start reads.
- **`HARPER_SET_CONFIG`, `HARPER_CONFIG` or `HARPER_DEFAULT_CONFIG`**, as `{"rollbackVersion": "5.4"}`. A value from one of these lasts as long as the variable does: [`activate_features` cannot remove it](#when-the-setting-comes-from-an-environment-variable). Prefer `HARPER_SET_CONFIG` or `HARPER_CONFIG`, which put the key back at every start. `HARPER_DEFAULT_CONFIG` yields to the configuration file, so a file edited or regenerated without the key stays without it.
- **An `HDB_CONFIG` template**, for a new install that should start with the setting.

There is no `ROLLBACKVERSION` environment variable and no `--ROLLBACKVERSION` argument. The key is spelled `rollbackVersion` exactly; another spelling is another key and sets nothing. `rollbackVersion` is a reserved component name.

Harper reads the setting once, when its process starts. A change to the file or through `set_configuration` takes effect at the next start of the Harper process ([`restart`](../operations-api/operations.md#restart), or a restart of the service or container). The one change that reaches a running process is `activate_features`.

#### Values

| `rollbackVersion`                                                            | What it does                                                                                                                                                      |
| ---------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Not set, or `null`                                                           | Nothing. Every feature of the running version is on                                                                                                               |
| The previous minor, such as `'5.4'` on v5.5                                  | Holds off the gated features that arrive in the running minor                                                                                                     |
| An earlier minor, such as `'5.3'` on v5.5                                    | Holds off the gated features of every version after it. The log warns at each start that only a rollback to the previous minor is tested                          |
| The running version or a later one                                           | Holds nothing. The log says so at each start                                                                                                                      |
| Anything else: a number, a boolean, a list, a map, `'v5.4'`, an empty string | Invalid. Every gated feature is held off, whatever its version, the log reports an error at each start, and `get_status` reports `"invalid"`. Harper still starts |

An invalid value holds everything because Harper cannot tell which version it was meant to protect. Correct it and restart, or run `activate_features` to remove it. Two forms differ when a configuration variable supplies them: an empty map is ignored, and a `$union` that is not a list stops the start ([Limits](#limits)).

### Activating

`activate_features` removes `rollbackVersion` from the configuration file and from the running process, on every thread. It takes no parameters, needs a `super_user`, and cannot be granted to another role through an `operations` list.

```json
{ "operation": "activate_features" }
```

```json
{
	"message": "Removed rollbackVersion (5.4) and activated 2 feature(s)",
	"runningVersion": "5.5.0",
	"activated": [
		{
			"name": "exampleLiveFeature",
			"version": "5.5",
			"description": "What the feature does",
			"restartRequired": false,
			"enabled": true,
			"state": "active"
		},
		{
			"name": "exampleFeature",
			"version": "5.5",
			"description": "What the feature does",
			"restartRequired": true,
			"enabled": false,
			"state": "restart-pending"
		}
	],
	"restartRequired": ["exampleFeature"]
}
```

`activated` lists the features this call released. One that needs no restart is on when the response arrives. `restartRequired` names the ones that take effect only when the Harper process next starts: run [`restart`](../operations-api/operations.md#restart), or restart the service or container. [`restart_service`](../operations-api/operations.md#restart_service) restarts worker threads inside the same process and is not enough.

The file is written durably before anything turns on. If the write fails, the response is a `500`, the features stay off in the running process, and the call can be repeated.

With no `rollbackVersion` set, the operation changes nothing and says so:

```json
{
	"message": "Nothing to activate: rollbackVersion is not set",
	"runningVersion": "5.5.0",
	"activated": [],
	"restartRequired": []
}
```

There is no way to activate one feature and not another through this operation (a feature's own [configuration](#explicit-configuration) does that), or to activate on a timer. The operation acts on the node that receives it. In a cluster, run it on each node.

#### When the Setting Comes From an Environment Variable

Harper writes the values of `HARPER_SET_CONFIG`, `HARPER_CONFIG` and `HARPER_DEFAULT_CONFIG` into the configuration file at each start. If one of them sets `rollbackVersion`, removing the key from the file would last only until the next start. `activate_features` therefore refuses with a `409` that names the variable, and changes nothing. Remove the key from the variable and restart Harper. The restart takes the variable's value back out of the file, so the features are on from that start.

A change to the variable takes effect when Harper restarts. Until then the same `409` is returned.

#### Limits

Set `rollbackVersion` in one place, and leave it there from before the upgrade until you activate. Harper composes the key from the configuration file and the three variables like any other setting, and does not guard the cases where they disagree or change:

- **Do not move the key between sources in the same restart as an upgrade.** Moving it from `HARPER_SET_CONFIG` or `HARPER_CONFIG` to a lower-precedence variable while the first stays set leaves that one start without the key. A value a variable wrote into the configuration file leaves the file when the variable does, so to keep it, set it in the file again after that restart. A feature that starts without the key can write data the earlier version cannot read.
- **A variable overrides the file.** `HARPER_SET_CONFIG` and `HARPER_CONFIG` replace the file's value, including with `null`, which is no setting, or with a value that is not a version, which holds every gated feature off. A map from a variable, such as `{"rollbackVersion": {"version": "5.4"}}`, also replaces the file's value, and removing the variable then removes the key altogether. An empty map from a variable is ignored, and a `$union` directive there that is not a list stops Harper from starting, as they are and do for any setting.
- **`HARPER_DEFAULT_CONFIG` gives way to the file.** It does not replace a value the file holds, and a file edited or regenerated without the key stays without it.
- **Another Harper process on the same root can rewrite the file.** A local `harper` command or a second start with different variables composes the configuration file again, and can put back a key `activate_features` removed, or remove one you set. Read `get_status` after a change, and after the next start.
- **A cloned node does not inherit the key.** On Harper Pro, a node cloned from a leader does not copy the leader's `rollbackVersion`. It keeps one from its own configuration file or variables, but its configuration write drops one that only its install template supplied.
- **A flush is as durable as the filesystem makes it.** `set_configuration` and `activate_features` flush the configuration file and its directory before they answer. Where the platform refuses a flush, as Windows does for a directory, they still succeed, and the change is as durable as that platform makes a rename.
- **`get_status` reports the moment it answers.** One that overlaps an `activate_features` call can show the state before it.

### Checking What Is Held

[`get_status`](../operations-api/operations.md#set_status--get_status--clear_status) with no `id` reports the running version, the `rollbackVersion` in force in the running process and Harper's gated features. A feature that a component registers only on its worker threads is not listed:

```json
{
	"featureActivation": {
		"runningVersion": "5.5.0",
		"rollbackVersion": "5.4",
		"features": [
			{
				"name": "exampleFeature",
				"version": "5.5",
				"description": "What the feature does",
				"restartRequired": true,
				"enabled": false,
				"state": "held"
			}
		]
	}
}
```

`rollbackVersion` is the `major.minor` in force, `"invalid"` for a value that is not a version, or `null` when none is in force. It reflects the process, not the file: after an edit to the file it changes at the next start.

| `state`           | Meaning                                                                                                      |
| ----------------- | ------------------------------------------------------------------------------------------------------------ |
| `held`            | Off because of `rollbackVersion`                                                                             |
| `restart-pending` | Released by `activate_features`, or its configuration changed, and it takes effect at the next process start |
| `active`          | On                                                                                                           |
| `configured`      | Set explicitly in the configuration, which decides `enabled` whatever `rollbackVersion` says                 |

While a feature is `restart-pending`, `restartRequired` in the same response is `true`.

While `rollbackVersion` is set, Harper writes one line to its log each time it starts, naming the features it holds off and the operation that releases them.

### Explicit Configuration

A feature's own configuration setting always wins over `rollbackVersion`, in both directions. Setting a feature on while `rollbackVersion` would hold it turns it on, and from then on the version you named may not be able to read that node's data: the choice to give up the rollback for that feature is yours. Setting it off keeps it off after `activate_features`.

### Setting It on a Node That Has Already Used the Features

`rollbackVersion` keeps a rollback open only if it is set before the newer version first starts. Set later, it still takes effect at the next start: the features it names turn off. That does not undo what they wrote.

- The older version still cannot read data a feature wrote while it was on. Rolling back is as unsafe as it was before you set the key.
- The newer version, with the feature now off, may not show that data either. It is not deleted, and is used again once the feature is back on.

Use it this way only to stop a feature from writing more while you decide what to do.

### Gated Features in v5.5.0

| Name               | What it does                                                                                                                                                                                 | Setting                                                          | Takes effect      | After rolling back to 5.4                                                                                                    |
| ------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------- | ----------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| `analyticsHistory` | Keeps analytics in the node's own tiered store and stops writing the `hdb_analytics` table. Not used while `hdb_analytics` replicates, which it does unless `analytics.replicate` is `false` | [`analytics.history`](../analytics/overview.md#analyticshistory) | Without a restart | 5.4 runs normally and writes the table again. It has no analytics for the time the feature was on. No other data is affected |

This one does not close the way back: 5.4 starts and runs on a node that has used it, and what it lacks is that time's analytics. By default, without `rollbackVersion`, analytics history is on from the first start of v5.5.0. From then on a query that reads `hdb_analytics` itself (SQL, a search operation, the Prometheus exporter) returns the rows from before the upgrade and nothing newer; [what to do first](../analytics/overview.md#reading-hdb_analytics-directly).

### What Is Guaranteed

With `rollbackVersion` naming the previous minor from before the upgrade, no gated feature of the new minor writes anything until you run `activate_features` or turn that feature on in its own configuration.

- **Gated features, and only those.** The setting does not cover a change that ships without the gate. v5.5.0 has one: local replicas now store a deadline that earlier versions misread, so [drain a node's replicas](../database/schema.md#replicaexpiration-and-replicarefreshfraction) before taking it back to 5.4. The upgrade notes of each release list what it does not cover.
- **One minor back.** Only a rollback to the previous minor is tested. A setting that names an earlier minor is honored, with a warning in the log.
- **Minor releases only.** A patch release does not add a gated feature.
- **Per node.** Each node reads its own configuration. A node added to a cluster starts with every feature on unless its own configuration sets `rollbackVersion`; a cloned node does not copy the setting from the node it clones. Features whose data replicates between nodes will state their own rule for mixed clusters when they ship.
