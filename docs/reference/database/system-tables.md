---
title: System Tables
sidebar_position: 80
sidebar_label: 'System Tables'
---

<!-- Source: versioned_docs/version-4.7/reference/analytics.md (primary — analytics system tables) -->
<!-- Source: versioned_docs/version-4.7/developers/applications/data-loader.md (hdb_dataloader_hash) -->
<!-- Source: versioned_docs/version-4.7/developers/replication/index.md (hdb_nodes, hdb_certificate) -->

# System Tables

Harper maintains a set of internal system tables in the `system` database. These tables store analytics, job tracking, replication configuration, and other internal state. Most are read-only from the application perspective; some can be queried for observability or management purposes.

System tables are prefixed with `hdb_` and reside in the `system` database.

## Analytics Tables

<VersionBadge version="v4.5.0" /> (resource and storage analytics expansion)

### `hdb_raw_analytics`

<VersionBadge type="changed" version="v5.5.0" />

No longer written. Before v5.5.0 this table held one record per second per active thread, kept for an hour, which the aggregation read back. From v5.5.0 the main thread aggregates the threads' reports in memory (see [Per-thread reports](../analytics/overview.md#per-thread-reports)). The table is still present so that it stays a local, non-replicated table beside nodes on earlier versions; Harper removes the records an earlier version left in it when the main thread receives its first analytics report after a start, if that is before it begins to shut down (so not on a node with analytics disabled or in read-only mode, nor on one that stops before any thread has reported; a removal that fails is tried again at the next start), and nothing adds to it. Read analytics with [`get_analytics`](../analytics/operations.md#get_analytics) instead.

### `hdb_analytics`

Stores per-minute aggregate analytics. Once per minute, Harper writes what all threads reported in that minute as summary records in this table. Query it for longer-term performance trends. From v5.5.0, a node with [`analytics.history`](../analytics/overview.md#analyticshistory) on (the default, unless [`rollbackVersion`](../configuration/upgrades.md#feature-activation) holds it off) writes those records to its history store and adds none to this table; read them with [`get_analytics`](../analytics/operations.md#get_analytics).

```json
{
	"operation": "search_by_conditions",
	"schema": "system",
	"table": "hdb_analytics",
	"conditions": [
		{
			"search_attribute": "id",
			"search_type": "between",
			"search_value": [1688194100000, 1688594990000]
		}
	]
}
```

A typical aggregate record:

```json
{
	"period": 60000,
	"metric": "bytes-sent",
	"method": "connack",
	"type": "mqtt",
	"mean": 4,
	"p1": 4,
	"p10": 4,
	"p25": 4,
	"median": 4,
	"p75": 4,
	"p90": 4,
	"p95": 4,
	"p99": 4,
	"p999": 4,
	"count": 1,
	"id": 1688589569646,
	"time": 1688589569646
}
```

For a full reference of available metrics and their fields, see [Analytics](../analytics/overview.md 'Complete analytics metrics reference').

## Data Loader Table

### `hdb_dataloader_hash`

<VersionBadge version="v4.6.0" /> <VersionBadge type="changed" version="v5.4.0" />

Used internally by the [Data Loader](./data-loader.md#change-detection) to track which records have been loaded and detect changes. Each entry stores a `hash` field with the SHA-256 content hash of a data file record so that unchanged records are not re-written on subsequent deployments.

Starting in v5.4.0, each entry's `id` primary key is a SHA-256 hex digest of the target database name (defaulting to `data`), table name, and encoded primary key value. Versions before v5.4.0 formatted `id` as `table:recordId` (or `database:table:recordId` when the data file specified `database`), using the record's `id` field.

<VersionBadge type="changed" version="v5.5.0" /> The Data Loader manages this table automatically. A new [database branch](../components/applications.md#branched-databases) copies the hashes and keeps subsequent changes in the branch.

## Replication Tables

### `hdb_residency_slots`

<VersionBadge version="v5.4.0" />

Stores one authoritative [shard map](../replication/residency.md#installed-maps) snapshot per database, keyed by `database`, with `version`, `digest`, `slots`, and complete nonoverlapping `ranges`. Install custom maps through the super-user `initialize_shard_map` operation. Active assignments cannot move, and deleting an installed map is refused. A lost or corrupted snapshot must be recovered; it is never regenerated from configuration.

### `hdb_nodes`

Stores the configuration and state of known nodes in a cluster, including connection details, replication settings, and revoked certificate serial numbers.

Can be queried to inspect the current replication topology:

```json
{
	"operation": "search_by_hash",
	"schema": "system",
	"table": "hdb_nodes",
	"hash_values": ["node-id"]
}
```

Used by the `add_node`, `update_node`, and related clustering operations. See [Replication](../replication/clustering.md) for details.

### `hdb_certificate`

Stores TLS certificates used in replication. Can be queried to inspect the certificates currently known to the cluster.

## Related Documentation

- [Analytics](../analytics/overview.md) — Full reference for analytics metrics tracked in `hdb_analytics`
- [Data Loader](./data-loader.md) — Component that writes to `hdb_dataloader_hash`
- [Replication](../replication/overview.md) — Clustering and replication system that uses `hdb_nodes` and `hdb_certificate`
- [Operations API](../operations-api/overview.md) — Querying system tables using `search_by_conditions`
