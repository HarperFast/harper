---
title: Upgrades and Rollback
sidebar_position: 50
sidebar_label: 'Upgrades and Rollback'
---

# Upgrades and Rollback

Harper is upgraded in place: install the new version and start it on the same root directory. This page covers what a start on another version does, how to go back one minor, and how Harper keeps features that cannot be rolled back from turning on as a side effect of an upgrade.

## Upgrading in Place

On every start Harper compares the version that last ran on the data with its own. When its own version is newer, it runs any upgrade steps for the versions in between and records the new version. It does not ask for confirmation, so an unattended start (a service manager, a container) completes the upgrade on its own.

## Rolling Back One Minor

Starting an older minor on data that a newer minor has run needs confirmation, because the older version may meet data it does not expect:

- In a terminal, Harper asks before it continues.
- Without a terminal, set `CONFIRM_DOWNGRADE=yes` in the environment or pass `--CONFIRM_DOWNGRADE=yes`. Without either, Harper exits with a message that names the setting.

Starting an older patch of the same minor needs no confirmation. Harper refuses to start on data from a newer major version.

Before rolling back, read the upgrade notes of the release you are leaving. They list what that release changed that an older version cannot read, and what to do first. Going from v5.5.0 back to 5.4, [drain the node's replicas](../database/schema.md#replicaexpiration-and-replicarefreshfraction) first: 5.5 stores a deadline with each local replica that 5.4 misreads.

## Feature Activation

<VersionBadge version="v5.5.0" />

Some features write data that the previous minor cannot read. Once such a feature has written, the node cannot go back. A feature released behind the activation gate does not turn on because the software was upgraded. Harper keeps it off until you activate, so the upgrade and the point of no return are two separate steps:

1. Upgrade. The node runs the new version with its gated features off.
2. Run it for as long as you need to trust it. No gated feature has written, so none of them stands in the way of [rolling back](#rolling-back-one-minor). What the release changed outside the gate still applies.
3. Activate. The features that were waiting turn on. For those features, this is the step that cannot be undone.

Each node keeps one value, its _activated version_: the newest `major.minor` whose features are on by default.

| Node                                          | Activated version                                                                                                                                              |
| --------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| New install                                   | The installed version. Nothing waits                                                                                                                           |
| New install that could not record its version | The installed version while that process runs. Unknown from the next start if the record is still missing. See [The Activation Record](#the-activation-record) |
| Upgraded from a version before v5.5.0         | The version it was upgraded from                                                                                                                               |
| Upgraded again, or rolled back and upgraded   | Unchanged. Only `activate_features` raises the value                                                                                                           |

### Activating

`activate_features` raises the node's activated version to the version it is running. It takes no parameters, needs a `super_user`, and cannot be granted to another role through an `operations` list.

```json
{ "operation": "activate_features" }
```

```json
{
	"message": "Activated features through 5.5",
	"runningVersion": "5.5.0",
	"activatedVersion": "5.5",
	"previousActivatedVersion": "5.4",
	"activated": [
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

`activated` lists the features this call turned on. `restartRequired` names the ones that take effect only when the Harper process next starts: run [`restart`](../operations-api/operations.md#restart), or restart the service or container. [`restart_service`](../operations-api/operations.md#restart_service) restarts worker threads inside the same process and is not enough.

Calling it again is safe: once the activated version is the running version, the response has empty lists and nothing changes. On a node with no feature waiting, the first call still raises the activated version, and its lists are empty. There is no way to lower the activated version, to activate one feature and not another, or to activate on a timer.

The operation acts on the node that receives it. In a cluster, run it on each node.

### Checking What Is Waiting

[`get_status`](../operations-api/operations.md#set_status--get_status--clear_status) with no `id` reports the running version, the activated version and Harper's gated features. A feature that a component registers only on its worker threads is not listed:

```json
{
	"featureActivation": {
		"runningVersion": "5.5.0",
		"activatedVersion": "5.4",
		"features": [
			{
				"name": "exampleFeature",
				"version": "5.5",
				"description": "What the feature does",
				"restartRequired": true,
				"enabled": false,
				"state": "waiting"
			}
		]
	}
}
```

| `state`           | Meaning                                                                                  |
| ----------------- | ---------------------------------------------------------------------------------------- |
| `waiting`         | Off until `activate_features` is run                                                     |
| `restart-pending` | Activated, or its configuration changed, and it takes effect at the next process start   |
| `active`          | On                                                                                       |
| `configured`      | Set explicitly in the configuration, which decides `enabled` whatever has been activated |

While a feature is `restart-pending`, `restartRequired` in the same response is `true`.

A node with features waiting writes one line to its log each time it starts, naming them and the operation.

### Explicit Configuration

A feature's own configuration setting always wins over activation, in both directions. Setting a feature on before you activate turns it on, and from then on the previous minor may not be able to read that node's data: the choice to give up the rollback for that feature is yours. Setting it off keeps it off after activation.

### What Is Guaranteed

After an in-place upgrade, no feature released behind the gate writes anything until you run `activate_features` or turn that feature on in the configuration.

- **Features released behind the gate, and only those.** The gate does not cover a change that ships without it. v5.5.0 has one: local replicas now store a deadline that earlier versions misread, so [drain a node's replicas](../database/schema.md#replicaexpiration-and-replicarefreshfraction) before taking it back to 5.4. No feature of v5.5.0 is behind the gate yet. The upgrade notes of each release list what the gate does not cover.
- **One minor back.** The guarantee is from a minor to the one before it. A node that skipped minors, such as 5.3 to 5.5, has no guarantee for the version it started from.
- **Minor releases only.** A patch release does not add a feature that waits for activation.
- **Per node.** Each node has its own activated version. A new node that joins a cluster is a new install and has every feature on, whatever the other nodes have activated. Features whose data replicates between nodes will state their own rule for mixed clusters when they ship.

### The Activation Record

The activated version is stored in `feature-activation.json` in the root directory. An older Harper ignores the file. Keep it with the root when you move or restore a node: a database backup does not include it.

If the file is missing on a node that has already run v5.5.0 or later, or cannot be read, Harper does not guess. The activated version is reported as `null` with an `unknownReason` of `missing`, `unreadable` (the content is not a version) or `inaccessible` (Harper is not permitted to read the file), every gated feature stays off unless its configuration turns it on, and the node logs an error at each start while a feature is waiting. There are two ways out:

- Stop Harper, put the node's own file back from a copy of its root, and start it. If you have no copy and know the node was never activated, write the file again: its whole content is one line, such as `{ "activatedVersion": "5.4" }`, naming the version the node was upgraded from. Either keeps the rollback as open as it was. It cannot reopen it: a node that had activated has already written what the previous minor cannot read.
- Run `activate_features`, which sets the value to the running version and turns the waiting features on. It replaces a missing or malformed file. It refuses, with a `503`, to write over a file that exists but that Harper is not permitted to read, since that file may record a later version: restore access to it, or replace it with Harper stopped.

On the first start after an upgrade from a version before v5.5.0, Harper has to record the version the node came from. If it cannot write the file, it stops instead of starting without that record. Make the root directory writable and start it again.
