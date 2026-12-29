---
title: Configuration Operations
sidebar_position: 30
sidebar_label: 'Operations'
---

<!-- Source: versioned_docs/version-4.7/developers/operations-api/configuration.md (primary) -->

# Configuration Operations

Operations API endpoints for reading and modifying Harper configuration.

_All operations in this section are restricted to `super_user` roles._

For the full list of configurable options, see [Configuration Options](./options.md).

---

## Set Configuration

Modifies one or more Harper configuration parameters. **Most changes require a [restart](../operations-api/operations.md#restart) or [restart_service](../operations-api/operations.md#restart_service) to take effect** (a [restart](../operations-api/operations.md#restart) for `threads.v8Flags`, [`storage.rocks.transactionLogAbortMarkers`](../database/storage-tuning.md#storagerockstransactionlogabortmarkers) and [`storage.rocks.transactionLogWriteIntents`](../database/storage-tuning.md#storagerockstransactionlogwriteintents)). A change to `replication.threads` takes effect only on a full `restart`.

Full-text request work limits (`storage.fullText.maxRawHitsPerRequest`, `storage.fullText.maxResultsPerRequest` and `storage.fullText.requestBudgetMilliseconds`) take effect in HTTP workers after `restart_service` or a full restart. Changes to `storage.fullText.query` or `storage.fullText.runtime` require a full Harper process restart; `restart_service` replaces neither the captured query policy nor native process budget. See [Full-text query execution](../resources/query-optimization.md#full-text-search-work-and-paging).

`operation` _(required)_ — must be `set_configuration`

`replicated` _(optional)_ <VersionBadge version="v5.2.0" /> — set to `true` to apply the same configuration change to all cluster nodes in a single call. The origin node applies the change first; if its local write fails, nothing is sent to peers. Requires replication to be configured.

Additional properties correspond to configuration keys in underscore-separated format (e.g. `logging_level` for `logging.level`, `clustering_enabled` for `clustering.enabled`).

A root component's `package` and `port` are set with `<component>_package` and `<component>_port`. The component name is kept whole, even when it contains `_`: `my_component_package` sets `my_component.package`. The one exception is a component's own nested port: when the part before `_<key>_port` names a component that already has a `package`, or whose `_package` or `_port` is in the same call, the port nests under it, so `my-app_network_port` sets `my-app.network.port`. A root entry named with the whole prefix always takes the port.

<VersionBadge type="changed" version="v5.5.0" /> A component whose entry already holds `<key>` as a map also takes its nested port, so the port still nests after a payload deploy, which removes `package` from the entry. Without a `package`, a nested port whose map the entry does not hold yet is written as a root entry named `my-app_network`.

For full-text settings, use individual parameter names such as `storage_fullText_maxRawHitsPerRequest`, `storage_fullText_query_maxQueryTerms`, `storage_fullText_query_maxQueryClauses`, `storage_fullText_query_maxFuzzyDistance`, or `storage_fullText_runtime_maxSearchThreads`. `set_configuration` does not accept a whole `storage_fullText` object; use `storage.fullText` as the section name only in the YAML configuration file.

:::warning Replicate cluster-appropriate parameters only
A replicated call sends the exact same values to every node. Do not include node-local parameters — ports, `node.hostname`, `rootPath`, storage/log file paths, TLS certificate or key paths, or `replication.hostname`/`url`/`routes` — as they would overwrite each peer's local values.
:::

### Body

```json
{
	"operation": "set_configuration",
	"logging_level": "trace",
	"clustering_enabled": true
}
```

### Response: 200

```json
{
	"message": "Configuration successfully set. You must restart Harper for new config settings to take effect."
}
```

### Replicated body

```json
{
	"operation": "set_configuration",
	"http_corsAccessList": ["app.example.com"],
	"replicated": true
}
```

### Response: 200 (replicated)

The `replicated` array reports per-node outcomes. A failed peer appears as `{ "status": "failed", "reason": "...", "node": "..." }` while `message` still reports overall success — always check the array when replicating. <VersionBadge type="changed" version="v5.5.0" /> When the peer answered with an error that has an HTTP status, such as a `400` for a configuration parameter it does not recognize, its entry also has `statusCode`, the status that peer decided. A peer that could not be reached or did not answer has no `statusCode`. A peer older than v5.4.2 sends only its error's text, so its entry has `statusCode` only for a `ClientError`, which reads as `400`.

```json
{
	"message": "Configuration successfully set. You must restart Harper for new config settings to take effect.",
	"replicated": [
		{
			"message": "Configuration successfully set. You must restart Harper for new config settings to take effect.",
			"node": "node-2"
		}
	]
}
```

To restart the whole cluster afterward, follow with [restart_service](../operations-api/operations.md#restart_service) using `"replicated": true` — it restarts nodes one at a time, so they never all restart at once. Each node stays in rotation while it restarts, so drain a node first if it must not serve during the change:

```json
{
	"operation": "restart_service",
	"service": "http",
	"replicated": true
}
```

`restart_service` restarts only worker threads, which keep the process's V8 flags and its `storage.rocks.transactionLogAbortMarkers` and `storage.rocks.transactionLogWriteIntents` values. A change to [`threads.v8Flags`](./options.md#applying-v8-flags), [`storage.rocks.transactionLogAbortMarkers`](../database/storage-tuning.md#storagerockstransactionlogabortmarkers) or [`storage.rocks.transactionLogWriteIntents`](../database/storage-tuning.md#storagerockstransactionlogwriteintents) takes effect only after a [restart](../operations-api/operations.md#restart), sent to each node in turn.

---

## Get Configuration

Returns the current Harper configuration.

`operation` _(required)_ — must be `get_configuration`

### Body

```json
{
	"operation": "get_configuration"
}
```

### Response: 200

```json
{
	"http": {
		"compressionThreshold": 1200,
		"cors": false,
		"corsAccessList": [null],
		"keepAliveTimeout": 30000,
		"port": 9926,
		"securePort": null,
		"timeout": 120000
	},
	"threads": 11,
	"authentication": {
		"cacheTTL": 30000,
		"enableSessions": true,
		"operationTokenTimeout": "1d",
		"refreshTokenTimeout": "30d"
	},
	"analytics": {
		"aggregatePeriod": 60
	},
	"replication": {
		"hostname": "node1",
		"databases": "*",
		"routes": null,
		"url": "wss://127.0.0.1:9925"
	},
	"componentsRoot": "/Users/hdb/components",
	"localStudio": {
		"enabled": false
	},
	"logging": {
		"auditAuthEvents": {
			"logFailed": false,
			"logSuccessful": false
		},
		"auditLog": true,
		"auditRetention": "3d",
		"file": true,
		"level": "error",
		"root": "/Users/hdb/log",
		"rotation": {
			"enabled": false,
			"compress": false,
			"interval": null,
			"maxSize": null,
			"path": "/Users/hdb/log"
		},
		"stdStreams": false
	},
	"mqtt": {
		"network": {
			"port": 1883,
			"securePort": 8883
		},
		"webSocket": true,
		"requireAuthentication": true
	},
	"operationsApi": {
		"network": {
			"cors": true,
			"corsAccessList": ["*"],
			"domainSocket": "/Users/hdb/operations-server",
			"port": 9925,
			"securePort": null
		}
	},
	"rootPath": "/Users/hdb",
	"storage": {
		"writeAsync": false,
		"caching": true,
		"compression": false,
		"noReadAhead": true,
		"path": "/Users/hdb/database",
		"prefetchWrites": true
	},
	"tls": {
		"privateKey": "/Users/hdb/keys/privateKey.pem"
	}
}
```
