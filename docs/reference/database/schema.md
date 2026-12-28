---
title: Schema
sidebar_position: 20
sidebar_label: 'Schema'
---

<!-- Source: versioned_docs/version-4.7/developers/applications/defining-schemas.md (primary) -->
<!-- Source: versioned_docs/version-4.7/reference/data-types.md (data types) -->
<!-- Source: versioned_docs/version-4.7/reference/dynamic-schema.md (dynamic schema behavior) -->
<!-- Source: versioned_docs/version-4.7/reference/blob.md (blob type) -->
<!-- Source: release-notes/v4-tucker/4.2.0.md (configurable schemas introduced) -->
<!-- Source: release-notes/v4-tucker/4.3.0.md (relationships, null indexing, BigInt) -->
<!-- Source: release-notes/v4-tucker/4.4.0.md (computed properties, custom indexing, auto-increment PKs) -->
<!-- Source: release-notes/v4-tucker/4.5.0.md (blob storage) -->
<!-- Source: release-notes/v4-tucker/4.6.0.md (vector indexing HNSW) -->

# Schema

Harper uses GraphQL Schema Definition Language (SDL) to declaratively define table structure. Schema definitions are loaded from `.graphql` files in a component directory and control table creation, attribute types, indexing, and relationships.

## Overview

<VersionBadge version="v4.2.0" />

Schemas are defined using standard [GraphQL type definitions](https://graphql.org/learn/schema/) with Harper-specific directives. A schema definition:

- Ensures required tables exist when a component is deployed
- Enforces attribute types and required constraints
- Controls which attributes are indexed
- Defines relationships between tables
- Configures computed properties, expiration, and audit behavior

Schemas are flexible by default — records may include additional properties beyond those declared in the schema. Use the `@sealed` directive to prevent this.

A minimal example:

```graphql
type Dog @table {
	id: Long @primaryKey
	name: String
	breed: String
	age: Int
}

type Breed @table {
	id: Long @primaryKey
	name: String @indexed
}
```

### Loading Schemas

In a component's `config.yaml`, specify the schema file with the `graphqlSchema` plugin:

```yaml
graphqlSchema:
  files: 'schema.graphql'
```

Keep in mind that both plugins and applications can specify schemas.

## Type Directives

Type directives apply to the entire table type definition.

### `@table`

Marks a GraphQL type as a Harper database table. The type name becomes the table name by default.

```graphql
type MyTable @table {
	id: Long @primaryKey
}
```

Optional arguments:

| Argument                 | Type      | Default                                | Description                                                                                                          |
| ------------------------ | --------- | -------------------------------------- | -------------------------------------------------------------------------------------------------------------------- |
| `table`                  | `String`  | type name                              | Override the table name                                                                                              |
| `database`               | `String`  | `"data"`                               | Database to place the table in                                                                                       |
| `expiration`             | `Int`     | —                                      | Seconds until a record goes stale (useful for caching tables)                                                        |
| `eviction`               | `Int`     | `0`                                    | Additional seconds after `expiration` before a record is physically removed                                          |
| `scanInterval`           | `Int`     | `(expiration + eviction) / 4`          | Seconds between eviction scans                                                                                       |
| `replicate`              | `Boolean` | true                                   | Enable replication of this table                                                                                     |
| `replicaExpiration`      | `Float`   | `3600`                                 | Seconds to keep a [local residency replica](#replicaexpiration-and-replicarefreshfraction); `0` stops new admissions |
| `replicaRefreshFraction` | `Float`   | `0.5`                                  | Fraction of `replicaExpiration` after which a read of a replica renews its lifetime; `1` never renews                |
| `audit`                  | `Boolean` | `logging.auditLog` for ordinary tables | Enable the table's transaction log; new tables with `@fullText` require explicit `true`                              |
| `cacheControl`           | `String`  | —                                      | `Cache-Control` header value emitted on anonymous GET/HEAD 200/304 responses for this table                          |
| `randomAccessFields`     | `Boolean` | `storage.randomAccessFields`           | [Pin this table's record encoding](#randomaccessfields)                                                              |

**`expiration`, `eviction`, and `scanInterval`**

These three arguments work together to control the full lifecycle of a cached record:

- **`expiration`** — When elapsed, a record is considered _stale_. The next request for a stale record triggers a fetch from the source. The record may still be served while revalidation is in progress.
- **`eviction`** — Additional time after `expiration` before the record is physically removed from the table. Setting `eviction > 0` lets you serve the stale record while revalidation happens and controls how long after expiration the data is kept on disk.
- **`scanInterval`** — How often Harper scans the table for records to evict. Defaults to one quarter of `expiration + eviction`.

You can provide a single `expiration` value and all three behaviors share the same TTL. To tune them independently:

```graphql
# Expire after 5 minutes, evict after 1 hour, scan every 10 minutes
type WeatherCache @table(expiration: 300, eviction: 3300, scanInterval: 600) {
	id: ID @primaryKey
	temperature: Float
}
```

**Changing or removing them** <VersionBadge type="changed" version="v5.4.0" />

`expiration` and `eviction` are saved with the table, and a restart applies what the schema last declared. `@table` (and `defineTable`) sets each of the two that it names and clears each one it omits, including a value `create_table` saved; setting one to `0` clears it too. Without `expiration`, records written afterwards no longer expire; without `eviction`, they are removed as soon as they expire. Records already written keep the expiry they were given. Before v5.4.0 an omitted value stayed in effect until the table was dropped. A TTL that application code sets at runtime (for example through `sourcedFrom` options) is not cleared by a schema that declares none or sets it to `0`; a TTL the schema itself set later is.

Each value must be a number of seconds, zero or more. A negative or non-numeric value fails the declaration with an error naming the table and the argument, and the table is left unchanged.

#### How `scanInterval` Determines the Eviction Cycle

`scanInterval` determines fixed clock-aligned times when eviction runs. Harper divides the clock into evenly spaced anchors based on the interval, calculated in the server's local timezone. As a result:

- The server's startup time does not affect when eviction runs.
- Eviction timings are deterministic and timezone-aware.
- For any given configuration, the eviction schedule is the same across restarts and across servers in the same local timezone.

**Example: 1-hour expiration** — default `scanInterval` = 15 minutes (one quarter of `expiration`). Eviction schedule:

```
00:00, 00:15, 00:30, 00:45, 01:00, ...
```

If the server starts at 12:05, the first eviction runs at 12:15 — not 12:20. The schedule is clock-aligned, not startup-aligned.

**Example: 1-day expiration** — default `scanInterval` = 6 hours. Eviction schedule:

```
00:00, 06:00, 12:00, 18:00, ...
```

#### Eviction with Indexing

Eviction removes non-indexed record data, but it does _not_ remove a record from its secondary indexes. If an evicted record matches a search query, Harper fetches the full record from the source on demand to satisfy the query. This means indexes remain fully functional even when most of the data has been evicted.

#### `replicaExpiration` and `replicaRefreshFraction`

<VersionBadge version="v5.4.0" /> <VersionBadge type="changed" version="v5.5.0" />

<EngineBadge engines="RocksDB" />

Local replicas are RocksDB-only. On the deprecated LMDB engine, remote reads remain proxy reads: no replica is stored and no replica sweep runs, regardless of these settings. The options still validate on LMDB.

On RocksDB, schema rescans apply changes to already-loaded tables on other workers. The new lifetime applies to subsequent admissions and renewals; existing deadlines are not rewritten. Setting `replicaExpiration: 0` stops new admissions and the sweep; existing replicas remain until overwritten or evicted.

On a table whose records live on specific nodes (see [sharding](../replication/sharding.md#by-record-content-setresidency)), a node that does not hold a record fetches it from a node that does. The fetched record is kept locally as a _replica_: a complete copy that reads and searches on that node use without contacting another node again. A replica does not move the record and is never replicated onward. A write by an owner reaches the node as an invalidation, which turns the replica back into a stub, so the next read fetches the new version. Tables using the older [`setResidencyById`](../replication/sharding.md#by-primary-key-only-setresidencybyid) mechanism keep no replicas. Schema-defined `@sharded` tables follow the rules below.

- **`replicaExpiration`** — Seconds a replica is kept. A sweep runs every quarter of this time, with a minimum interval of one second, and reduces replicas past their lifetime back to their indexed stubs. A replica can still be served until the sweep reaches it; the next read after demotion fetches the record again. `0` disables new replica admissions and the sweep. A replica never outlives the record's own `expiration`, if it has one. When free space is low, replicas are demoted sooner; see [Local replicas under storage pressure](./storage-tuning.md#local-replicas-under-storage-pressure). With `0`, existing replicas are not demoted under storage pressure either.
- **`replicaRefreshFraction`** — A read of a replica after this fraction of `replicaExpiration` has passed renews the lifetime, so records that stay in use stay local. Must be greater than `0` and at most `1`; `1` gives every replica a fixed lifetime.

[Schema-defined sharding](../replication/residency.md#ownership-reads-and-writes) tables with secondary indexes can retain replicas for key-derived slots. With positive `replicaExpiration`, a non-owner writer also keeps its complete write as a temporary replica under the same expiry and replacement rules. This local copy never counts as owner confirmation. Setting the lifetime to `0` does not drain existing replicas; see the [rollback procedure](../replication/residency.md#rollback).

Before rolling back to a build that predates replica header deadlines, drain the replicas on each node while it still runs the newer build. Pause reads and writes that admit or renew replicas, leave a positive replica lifetime configured, and wait for cleanup. For each eligible table, verify that `describe_table` with `exact_count: true` reports `replica_count: 0` before starting the older executable. For a table that formerly had indexes or used explicit row residency, describe can omit the replica count. If you cannot verify that all replicas have drained, restore a backup taken before the upgrade for the rollback. The older decoder cannot read a row carrying the deadline field. A legacy deadline column family, if present, retains its old entries until the table is dropped.

```graphql
# Keep fetched records for a day; a read after six hours renews them
type Order @table(replicaExpiration: 86400, replicaRefreshFraction: 0.25) {
	id: ID @primaryKey
	region: String @indexed
}
```

#### `randomAccessFields`

<VersionBadge version="v5.1.0" />

Encodes this table's records as typed random-access structures, so a single field can be read without decoding the whole record. It suits tables whose records carry a stable set of fields with stable types, and should be left off for wide, sparse, or variably typed schemas. See [Storage Tuning — Record Encoding](./storage-tuning.md#storagerandomaccessfields) for the trade-off and for how to check where a table sits against the structure bound.

Declaring the argument _pins_ this table's encoding when the table is created: the table keeps it regardless of the [`storage.randomAccessFields`](../configuration/options.md#storage) setting, which otherwise applies to every table that does not declare it. That cuts both ways — a fleet-wide change to the global setting will not move a table that pins its own encoding, and editing the argument later does not repin an existing table. Omit the argument when creating a new table to follow the global setting instead.

```graphql
type Reading @table(randomAccessFields: true) {
	id: ID @primaryKey
	sensorId: String @indexed
	celsius: Float
	recordedAt: Int
}
```

**Examples:**

```graphql
# Override table name
type Product @table(table: "products") {
	id: Long @primaryKey
}

# Place in a specific database
type Order @table(database: "commerce") {
	id: Long @primaryKey
}

# Auto-expire records after 1 hour (e.g., a session cache)
type Session @table(expiration: 3600) {
	id: Long @primaryKey
	userId: String
}

# Disable replication for this table explicitly
type LocalRecord @table(replicate: false) {
	id: Long @primaryKey
	value: String
}

# Combine multiple arguments
type Event @table(database: "analytics", expiration: 86400) {
	id: Long @primaryKey
	name: String @indexed
}
```

**Database naming:** Since all tables default to the `data` database, when designing plugins or applications, consider using unique database names to avoid table naming collisions.

**Replication:** Replication is enabled by default for all tables. Note that if you disable replication on a table and re-enable it later, it will not catch-up on previous writes during when the replication was disabled.

#### `cacheControl`

<VersionBadge version="v5.2.0" />

The `cacheControl` argument sets a `Cache-Control` header value emitted on anonymous (unauthenticated) GET/HEAD `200`/`304` responses for this table. It is designed for tables whose content is public and safe for shared caches (CDNs, reverse proxies) to store.

```graphql
type Product @table(cacheControl: "public, max-age=60") @export {
	id: Long @primaryKey
	name: String
	price: Float
}
```

Key semantics:

- **Anonymous reads only.** The header is emitted only when the request carries no authenticated principal. Authenticated responses instead receive an identity floor of `Cache-Control: private, no-cache` (plus `Vary: Authorization`/`Cookie`) — the table declaration is not inherited by authenticated reads.
- **Explicit opt-in required.** Anonymous readability alone does not cause Harper to emit shared-cache headers, because a table gated on request attributes (IP, headers, etc.) could leak across a URL-keyed cache. The `cacheControl` declaration is the explicit statement that the content is safe to cache publicly.
- **Never on 401 responses.** A rejected request always gets `Cache-Control: private, no-cache` regardless of any declaration.
- **Visible in `describe_table`.** The value is stored with the table schema and surfaces in the Operations API's `describe_table` output.

The declaration can equivalently be made as a `static cacheControl` property on an exported JavaScript resource class:

```javascript
export class Product extends tables.Product {
	static cacheControl = 'public, max-age=60';
}
```

See [REST Headers / Cache-Control](../rest/headers.md#cache-control) for the full caching behavior and how `Cache-Control` interacts with authentication headers.

### `@sharded`

<VersionBadge version="v5.4.0" />

Defines immutable primary-key placement on a schema-defined RocksDB table. LMDB declarations are refused; legacy residency functions are unchanged. `slots` is the database-wide count (`1` through `65536`), adopting the installed map's count or defaulting to `1024`. The key hash selects a slot and the installed database map selects its shard. `by` and `slotFrom` are not supported yet; see [concurrent-move design (#1178)](https://github.com/HarperFast/harper-pro/issues/1178) and [Schema-defined sharding](../replication/residency.md).

### `@export`

Exposes the table as an externally accessible resource endpoint, available via REST, MQTT, and other interfaces.

```graphql
type MyTable @table @export(name: "my-table") {
	id: Long @primaryKey
}
```

The optional `name` parameter specifies the URL path segment (e.g., `/my-table/`). Without `name`, the type name is used.

`@export` alone does not serve HTTP traffic — REST must also be enabled for the application, either explicitly with `rest: true` in its `config.yaml` or by Harper's built-in default for a component directory that has no configuration file at all. See [REST Overview / Tables and Their Automatic Endpoints](../rest/overview.md#tables-and-their-automatic-endpoints) for the endpoints an exported table produces and the exact conditions.

:::warning `@export` is a routing directive, not an access control
Omitting `@export` removes the REST/MQTT route for a table (callers get 404), but it does **not** protect the data. The table still exists in the database and remains accessible through the Operations API and SQL, subject to RBAC, to administrators and roles with the required operation and table permissions. For table-level confidentiality, omit the table from a role's grants or set its table-level `read` permission to `false` rather than relying on the absence of an export route. To protect individual fields, configure `attribute_permissions` as a whitelist: list every field the role may read and omit the restricted field (or list it with `read: false`). Also account for the [filter side-channel on exported Resources](../users-and-roles/overview.md#filter-side-channel-for-read-restricted-attributes).
:::

### `@sealed`

Prevents records from including any properties beyond those explicitly declared in the type. By default, Harper allows records to have additional properties.

```graphql
type StrictRecord @table @sealed {
	id: Long @primaryKey
	name: String
}
```

### `@hidden` (Type Directive)

Suppresses the type from introspectable surfaces — MCP tool descriptors and the OpenAPI document. The table still exists; data is still queryable through Harper's other interfaces subject to RBAC. `@hidden` is a **metadata-visibility** directive, not an access-control mechanism: use table-level role permissions to control access to the table and `attribute_permissions` to control access to individual fields.

```graphql
type InternalConfig @table @hidden {
	id: Long @primaryKey
	value: String
}
```

:::warning `@hidden` does not restrict data access
`@hidden` only suppresses a type or field from generated API specs and MCP tool schemas. The underlying data remains available on every surface through which the table is reachable — REST, MQTT, and GraphQL when the table is exported, plus SQL and the Operations API — subject to the user's role permissions. Do not use `@hidden` as a confidentiality control. To restrict access to a table, omit it from a role's grants or set its table-level `read` permission to `false`. To restrict access to an individual field, configure role `attribute_permissions` as a whitelist: list every permitted field and omit the restricted field (or list it with `read: false`). Also account for the [filter side-channel on exported Resources](../users-and-roles/overview.md#filter-side-channel-for-read-restricted-attributes).
:::

`@hidden` is also available as a [field directive](#hidden-field-directive) to suppress individual attributes.

### `@rowAccess`

<VersionBadge version="v5.5.0" />

Limits which rows a principal from an [external identity provider](../security/identity-providers.md) can read and write, by comparing each row with values from that principal's token. Rules are conditions in the [REST query grammar](../rest/querying.md), with `$user.id`, `$user.provider` and `$user.claims.<name>` standing for the principal's id, the name of the provider that issued its token, and its mapped claims.

```graphql
type Note
	@table
	@export
	@rowAccess(read: ["ownerId==$user.id", "tenantId==$user.claims.tenant&shared==true"], write: "ownerId==$user.id") {
	id: ID @primaryKey
	ownerId: String @indexed
	tenantId: String @indexed
	shared: Boolean @indexed
	body: String
}
```

`$user.id` is the subject the provider issued, so two providers can issue the same one. If principals from more than one provider can reach a table, qualify the id, for example `ownerId==$user.id&providerId==$user.provider` with both attributes `@indexed`.

A principal can read a row that matches any `read` rule, and write a row that matches the `write` rule. Within a rule, `&` is and, `|` is or, and parentheses group, as in a query string. A rule may also compare the principal alone, such as `$user.claims.role==support`, which admits every row for a principal whose `role` claim is `support`.

`@rowAccess` only applies to identity-provider principals. Users stored in Harper, including `super_user`, keep the access their role gives them. For a provider principal, it narrows the role rather than replacing it: the role still needs table `read` (and `insert`, `update` or `delete`) permission, and a row outside the rules stays out of reach whatever the role allows.

How each kind of access is scoped:

- **Search and queries** - the read rules are added to the query, so the index scan itself is limited. A query with `|` cannot widen it. A scoped search reports no total count, and `GET /Note/` (the table description) omits the table's size.
- **Get by id** - a row outside the read rules is reported as not found.
- **Put, patch and delete** - the row as it was and the row as it would be both have to match the `write` rule, or the write is refused with `403`. So a principal cannot change `ownerId` to give a row away, or create a row owned by someone else. On a table with a [source](../resources/overview.md), the source holds the rows, so a scoped principal's puts, patches, deletes and publishes are all refused with `403` before the source sees them, while its reads are scoped as described here. Without a `write` rule, writes are limited only by the role; without a `read` rule, so are reads.
- **Publish** - a message to a row the `write` rule rejects is refused, and so is a message to the table's root topic. A message to a key with no row is checked as that key's row would be, so `write: "id==$user.id"` lets each principal publish to its own topic only.
- **Subscriptions** (MQTT, WebSockets, Server-Sent Events) - a change is delivered only when the row as changed matches the read rules. Deletes and messages are not delivered to a scoped subscriber, because there is no row left to check. A subscription to the table is not sent its current rows (MQTT retained messages included): read them with a scoped query, then subscribe from that point, or ask for history with `startTime` or `previousCount`, which is scoped the same way. A subscription to one row is sent that row if it is in scope. Changing any table's rules ends the open subscriptions of every principal the rules scope, and they subscribe again under the new rules.
- **Relationships** - a scoped principal cannot select, filter or sort through a [relationship](#relationships) into another table that has `@rowAccess` (`403`), since related rows are read past that table's rules, and a REST read leaves an `@enumerable` relationship into one out for it. A record's own serialization (a record your resource returns, a subscription message) leaves such a relationship out for every principal, since it does not know who the record is for; a REST read, or a select that names the relationship, includes it for a principal the related table does not scope, whether the relationship is on the record or on one it relates to. A select that names a relationship without listing its properties returns the related records' own serialization, so list the relationship there too (`select(id,shelf{id,featured})`). Relationships into tables without `@rowAccess` are unaffected.

When a rule refers to a claim the token does not carry, the comparison that uses it is false, so a missing claim never matches a row (`!=` included). A claim that holds a list matches with `==` when the row's value is any member of the list, so `tenantId==$user.claims.tenants` works for a principal in several tenants. Any other comparison against a list, `!=` and the `not_` comparators included, never matches, even when the list is empty.

Rules are checked when the schema loads, and an invalid one fails the load. The attributes they compare must be `@indexed` or the primary key, and cannot be nested paths, relationships or computed attributes. The comparators allowed are `==`, `!=`, `=lt=`, `=le=`, `=gt=`, `=ge=`, `=in=`, `=sw=` and `=between=`. `read` takes a string or a list of up to 32 rules, and each rule is at most 4096 characters.

A table defined in code takes the same rules as an option:

```javascript
import { defineTable, types } from 'harper';

export const Note = defineTable(
	'Note',
	{ id: types.id.primaryKey, ownerId: types.string.indexed, body: types.string.nullable },
	{ rowAccess: { read: ['ownerId==$user.id'], write: 'ownerId==$user.id' } }
);
```

#### Checking rows in code

`Table.rowAccessFor(context, kind)` binds a table's rules to a principal, for a component that checks rows it already holds, rather than reading them through the table. `context` defaults to the current request's, and `kind` to `'read'`. The result has two members:

- `allows(record)` - for `'read'`, whether the principal may read `record`. For `'write'`, `allows(record, next)` says whether it may write the row from `record` to `next`; each is checked only when given, so `allows(null, next)` checks an insert and `allows(record)` checks a row as it stands. A row must hold every attribute the rules name, its primary key included, so check it before selecting attributes out of it. A principal the rules scope writes no row of a table with a source.
- `key` - a string naming the rows the rules bind the principal to on this table, for this kind: principals with one key are bound to the same rows. The converse does not hold, since a claim that lists the same values in another order gives another key. A change of rules or claims changes it when it changes the bound rows. It names rows of the table as it is: a table or branch dropped and made again under the same name can give the same key, so clear what you cached or saved under it, positions included, when you do that. Use it to share a list of rows, or which of them a principal may see, between principals.

Bind the principal the request authenticated. A principal the rules do not scope, or a table without `@rowAccess`, is allowed every row, and so is a call outside a request that is given no context, so pass one there. Inside a source's callback the request's principal is bound, and inside a scoped request a context with no principal throws a `400` error. A binding holds the rules and claims it was made with, so bind again for each request rather than keep one. The role's permissions are not part of the check: a read or write still needs the table permission, and two principals with one `key` may have roles that show them different attributes, so apply the role's attribute permissions to what you return, and include the role in a cache key when what is cached holds attributes. A write's own check, made when it commits against the row as it is then, still applies. A claim that cannot be compared with its attribute's type throws a `400` error that does not quote the claim, here and in a scoped read or write.

```javascript
import { tables } from 'harper';

const readable = tables.Note.rowAccessFor(); // the current request's principal, bound for this request
// still subject to the role's table and attribute permissions before it is returned
const visible = notes.filter((note) => readable.allows(note));
const writable = tables.Note.rowAccessFor(undefined, 'write');
const editable = visible.filter((note) => writable.allows(note));
```

## Documenting Types and Fields

Harper picks up GraphQL's standard triple-quoted docstrings on type and field definitions. Docstrings flow through to:

- **MCP** — `Table.description` (consumed as a prefix on every verb-tool description) and `inputSchema.properties[*].description` on derived tool schemas
- **OpenAPI** — `components.schemas[*].description`, per-property `description`, and the path-level `description` for every verb on the resource

```graphql
"""
Product catalog row — what shows up in the storefront listing,
search, and inventory feeds. One row per SKU.
"""
type Product @table @export {
	"""
	Stock keeping unit — globally unique across catalogs.
	"""
	sku: String! @primaryKey

	"""
	Display name shown in the storefront.
	"""
	name: String!

	"""
	Retail price in cents (USD).
	"""
	priceCents: Int!
}
```

Docstrings on `@hidden` fields are dropped from the descriptive surfaces alongside the field itself.

> **Trust model.** Docstrings reach LLMs and public OpenAPI consumers verbatim. Treat them as code: don't put secrets, internal-only commentary, or speculative prose in them. Use `@hidden` to suppress fields that shouldn't surface publicly.

## Field Directives

Field directives apply to individual attributes in a type definition.

### `@primaryKey`

Designates the attribute as the table's primary key. Primary keys must be unique; inserts with a duplicate primary key are rejected.

```graphql
type Product @table {
	id: Long @primaryKey
	name: String
}
```

If no primary key is provided on insert, Harper auto-generates one:

- **UUID string** — when type is `String` or `ID`
- **Auto-incrementing integer** — when type is `Int`, `Long`, or `Any`

<VersionBadge type="changed" version="v4.4.0" />

Auto-incrementing integer primary keys were added. Previously only UUID generation was supported for `ID` and `String` types.

Using `Long` or `Any` is recommended for auto-generated numeric keys. `Int` is limited to 32-bit and may be insufficient for large tables.

### `@indexed`

Creates a secondary index on the attribute for fast querying. Required for filtering by this attribute in REST queries, SQL, or NoSQL operations.

```graphql
type Product @table {
	id: Long @primaryKey
	category: String @indexed
	price: Float @indexed
}
```

If the field value is an array, each element in the array is individually indexed, enabling queries by any individual value.

Null values are indexed by default (Added in: v4.3.0), enabling queries like `GET /Product/?category=null`. That query matches records that store `null`, not records that omit the attribute; see [Null and Omitted Values](../rest/querying.md#null-and-omitted-values).

#### Adding an Index to a Table That Has Records

<VersionBadge type="changed" version="v5.4.4" />

Adding `@indexed` to an attribute of a table that already has records starts a build of the index in the background. The table stays readable and writable while it builds.

Until the build finishes, a query that needs the index is refused with a retryable `503` whose code is `INDEX_REBUILDING`, instead of returning some of the matching records. See [Querying an Attribute Whose Index Is Still Building](../resources/query-optimization.md#querying-an-attribute-whose-index-is-still-building). The index is ready when such a query succeeds. Harper also logs `Indexing <table> attributes` when a build starts and `Finished indexing <table> attributes` when it completes, at the `info` level.

A build that is interrupted, for example by a restart, continues from its last checkpoint the next time the table loads. A build that fails is retried the same way. In both cases the index stays unavailable until a build completes.

From v5.4.4, a build of a plain `@indexed` index indexes every record as it was last written, including records written while the build runs. In earlier releases, a record written during a build could keep an index entry for a value it no longer had, so a query for the old value returned it, or lack the entry for its new value. [Rebuild](#rebuilding-an-index) an index that an earlier release built while its table was taking writes. On LMDB, a build now takes about twice as long.

Two cases are outside that guarantee:

- An index with a `type`, such as `HNSW`, is built by its own mechanism.
- A write can miss the index when the worker handling it has not loaded the schema change yet. This is most likely for an operation that was already running when the index was added, such as an import job. Let such operations finish before adding or rebuilding an index, or rebuild it once they have.

#### Rebuilding an Index

Removing `@indexed` from an attribute and adding it back builds the index again from the table's records. Use this to repair an index whose entries do not match its records:

- An index built before v5.4.4 while its table was taking writes.
- An index with `null` entries left wrong by a release before v5.4.0. A record that stores `null` can be missing from `attribute=null` queries, or a record with a value can be returned by them. Writing the record again with the same value does not repair either.

To rebuild:

1. Remove `@indexed` from the attribute and deploy the schema. Until step 2, a query that filters on the attribute scans the table, or is refused where a full scan is not allowed.
2. Add `@indexed` back and deploy the schema again. Harper clears the index and starts the build.
3. Wait until a query on the attribute succeeds rather than returning `503` `INDEX_REBUILDING`, then check a query whose result you know, including `attribute=null` if the attribute holds nulls.

From v5.4.4 the table can keep taking writes during these steps, with the limit of any build: a write can miss the index when the worker handling it has not loaded the schema change yet. To rule that out, stop writes to the table from step 2 until the build completes. On an earlier release, stop all writes to the table from step 2 until the build completes, or the rebuilt index can be wrong in the same way.

### `@embed`

<VersionBadge version="v5.1.0" />

Automatically computes an embedding vector for the attribute whenever the source field is written, using a configured [embedding model](../models/overview):

```graphql
type Document @table {
	id: Long @primaryKey
	text: String
	embedding: [Float] @embed(source: "text", model: "default")
}
```

- `source`: the name of the field to embed. Must be a declared field on the same type, passed as a string literal.
- `model`: the logical name of a configured embedding model, passed as a string literal.

The attribute type must be `[Float]`. The attribute is automatically indexed with an [HNSW vector index](#vector-indexing), so it is immediately searchable by similarity; an explicit `@indexed` on the same attribute is allowed only if it is also HNSW.

Write semantics:

- Creating a record with the source field, or updating the source field, computes the vector before the write commits (with `inputType: 'document'`). A failure to compute the embedding fails the write. That includes a source value longer than the model's context window, on a provider that rejects over-long inputs. `@embed` does not pass [`truncate: true`](../models/api#truncating-long-inputs); only `models.embed()` calls can set it.
- An update that does not touch the source field leaves the vector unchanged.
- Setting the source field to `null` sets the vector to `null`.
- Replicated writes and audit-log replays do not re-embed — the vector travels with the record, and only the node that accepted the original write calls the model.
- <VersionBadge type="changed" version="v5.3.0" /> On a read-only node the embedding is not computed: writes cannot commit there, and a caching table serves a record filled from its source without computing the vector or caching the row.

Multiple `@embed` attributes on one type are computed concurrently.

<VersionBadge version="v5.5.0" /> To search by similarity to a text, pass the text in the vector `sort` and Harper embeds it with the same model, as a query: see [Searching by Text](#searching-by-text).

### `@fullText`

<VersionBadge version="v5.3.0" /> <EngineBadge engines="RocksDB" />

Creates a BM25-ranked full-text derived index from one or more stored text fields. Declare the directive on a nullable `FullText` field; that field's name identifies the index.

```graphql
type Product @table(database: "catalog", audit: true) {
	id: ID @primaryKey
	name: String
	description: String
	tags: [String]
	catalogSearch: FullText @fullText(fields: [{ name: "name", weight: 3 }, { name: "description" }, { name: "tags" }])
}
```

The `FullText` field is query-only. It is not stored with records or exposed as a selectable record property. Add another `FullText` field to create another independent index. Full-text indexes require RocksDB and an audited table. They are local derived state rebuilt from committed table data rather than authoritative record storage. See [Full-Text Search Configuration](../full-text-search/configuration.md) for the complete field contract, structured filters, phrase and prefix storage, synonyms, highlighting, and rebuild behavior.

### `@decide`

<VersionBadge version="v5.3.0" />

Automatically makes a typed decision about the source field whenever a write carries it, using a configured [decision model](../models/overview#configuration) ([Start here: typed decisions](../models/overview#start-here-typed-decisions) walks through a first one), and stores the chosen value on the attribute and, optionally, its probability on a second attribute:

```graphql
type Ticket @table {
	id: Long @primaryKey
	body: String
	route: String @decide(source: "body", values: ["billing", "refund", "bug", "other"], confidence: "routeConfidence")
	routeConfidence: Float @indexed
	urgent: Boolean @decide(source: "body")
	severity: Int @decide(source: "body", minimum: 1, maximum: 5)
}
```

- `source`: the name of the field to decide about. Must be a declared field on the same type, passed as a string literal. A string is passed to the model as text; an object is passed as program state.
- `values`: the allowed strings, for a `String` attribute: 2 to 255 distinct values, passed as a list of string literals.
- `minimum`, `maximum`: the inclusive range, for an `Int` attribute: at most 255 values, passed as integer literals.
- `model`: the logical name of a configured decision model, passed as a string literal. Defaults to `"default"`.
- `confidence`: the name of a nullable `Float` field on the same type that receives the probability of the chosen value. Optional.
- `decision`: the name of a nullable `String` field on the same type that receives the [id of the decision's durable record](../models/api#decide), so an outcome can later be [recorded](../models/api#recordoutcome) for the stored value. Optional; see [Recording outcomes for a decided attribute](#recording-outcomes-for-a-decided-attribute).
- `instructions`: task framing sent to the model with every decision, passed as a string literal. Optional.

The attribute type selects the [decision schema](../models/api#decision-schemas): `String` with `values` is an enum, `Boolean` takes no further arguments, and `Int` with `minimum` and `maximum` is a bounded integer. Other attribute types are rejected. The attribute and the confidence field must be nullable, because a `null` source clears them, and neither can be the primary key or `@computed`. The closed set is validated when the schema loads, so a bad `values` list fails deployment rather than the first write. The attribute is not indexed implicitly: add `@indexed` to query by the value, and index the confidence field to query by probability, as above.

Write semantics match `@embed`:

- Creating a record with the source field, or updating the source field, calls `models.decide` before the write commits and stores the value and the probability from that one decision. A failure to decide fails the write, so the two are never written separately. The hook sees the write payload before table validation, so a write that is later rejected has already paid for its decisions.
- An update that does not touch the source field leaves both unchanged. The decided attribute and its confidence field are ordinary attributes: a write that carries them without the source stores them as given, so a stored probability records a model call rather than proving one. The `decision` field is not: see [Recording outcomes for a decided attribute](#recording-outcomes-for-a-decided-attribute). Three writes change the source without deciding again, as with `@embed`: a tracked-instance edit that assigns the source after `update()` and saves, a CRDT operation payload on the source, and a write sent with `x-replicate-from: none`. All three keep the previous pair, and the previous decision id, beside the new source, including when the new source is `null`.
- Setting the source field to `null` sets both to `null`, and the `decision` field too when the directive names one.
- Replicated writes and audit-log replays do not decide again — the value and probability travel with the record, and only the node that accepted the original write calls the model. Upgrade every node that accepts writes before adding `@decide` to a schema: a node that does not know the directive commits the source without the pair, and the other nodes store what it sent.
- Changing `values`, the model or the instructions applies to writes from then on. Existing rows keep their values, and no index is rebuilt.
- On a caching table (one populated from a `sourcedFrom` source), the decision runs when a record is filled from its source, after the reader's `GET` has already returned the source record. A failure there aborts only the cache write: the reader sees no error, the row is not cached, and the next read fetches from the source and decides again. The first read of an uncached row does not wait for the decision, so do not rely on it carrying the decided value or its decision id. On a node running in read-only mode no write can commit, so neither `@decide` nor `@embed` calls a model there, and a caching table serves the source record without storing it.

Every `@decide` attribute on a type is decided concurrently, alongside any `@embed` attributes. When one of them fails, the others are signalled to stop and the write fails once they have settled. A derived field has exactly one writer: two directives cannot name the same attribute, confidence or decision field, and a directive cannot use another directive's output as its source.

The probability is whatever the configured backend reports, or, from v5.3.1, its [calibrated](../models/calibration) form when a correction applies. With the built-in [generative adapter](../models/backends#generative-decision-adapter) under its default `scoring: auto`, an attribute the generative model can score ([OpenAI](../models/backends#openai) scores up to 20 allowed values from token log-probabilities) gets a normalized log-probability score from one scoring call; an attribute it cannot score, a model that exposes no log-probabilities, and a call that every scoring candidate declines are voted over `samples` completions instead; a decline after the scoring request was sent is billed before the vote, while a decline decided before any request, such as more allowed values than the backend can score, costs nothing. Without calibration neither number is a measured probability, so a threshold such as `routeConfidence < 0.7` is a review-queue rule rather than a guarantee. Cost follows the same split: the `Ticket` type above makes three decisions on every write that carries `body`, three scoring calls when every attribute scores or fifteen completions at the default `samples` when they vote, including a write that table validation later rejects. On a caching table the count is per fill rather than per write: every fill of an uncached or expired record decides again, even when the source has not changed, and a fill whose decision fails is not cached, so the next read pays again. Any reader of an uncached key spends a decision, so limit who can read a caching table that decides. A vote also needs a generative candidate with the `structuredOutput` capability unless the decision entry sets `requireStructuredOutput: false`; a group with none fails the write before any completion is requested. For a high write rate, route the directive's model name to a scoring-capable generative model or a single-call decision backend, or lower `samples`.

A component can replace the default decider for an attribute with the table's static `setDecideAttribute(name, decider)`, for example `tables.Ticket.setDecideAttribute('route', decider)`. The decider receives the write payload and returns `{ value, probability }`, or `null` to clear the attribute and its confidence and decision fields; when the directive names a `decision` field the decider may also return the `id` of a `models.decide` call it made with `persist: true`, and a missing `id` stores `null`, meaning no recorded decision. An override for a directive without a `decision` field has no use for `persist: true`: nothing could reach the record. The value must be one the directive allows, the probability is required when the directive names a confidence field, and the override survives a schema reload. Its second argument carries a `signal` that aborts when another hook of the same write fails, so a decider that forwards it to its own model call lets the write fail promptly.

#### Recording outcomes for a decided attribute

A directive records its decision only when it names a `decision` field, the same choice [`persist: true`](../models/api#recording-decisions) makes for a direct `models.decide` call. Without one, nothing is stored beyond the model call's entry in `hdb_model_calls`. With one, the directive decides with `persist: true` and the field holds the decision's id, which [`models.getDecision()`](../models/api#getdecision) reads and [`models.recordOutcome()`](../models/api#recordoutcome) records what actually happened for:

```graphql
type Ticket @table {
	id: Long @primaryKey
	body: String
	route: String @decide(source: "body", values: ["billing", "refund", "bug", "other"], decision: "routeDecision")
	routeDecision: String
}
```

```javascript
import { models, tables } from 'harper';

async function recordRoute(ticketId, route) {
	const ticket = await tables.Ticket.get(ticketId);
	if (!ticket?.routeDecision) return undefined;
	return models.recordOutcome(ticket.routeDecision, { truth: { kind: 'value', value: route } });
}
```

- The `decision` field is written by the directive only. A write that carries it is rejected with a `400` unless the same write carries the source, whose new decision then replaces it; a replicated write or an audit-log replay stores the id it carries. An `x-replicate-from: none` request is not exempt. The check sees the write payload only: code that assigns the field on a tracked instance after `update()` and saves is not checked, like the tracked-instance source edit above, so trusted code should leave the field to the directive.
- The id is provenance, not authorization. `recordOutcome` checks only the request's tenant, and a request with no tenant can report on any decision, so the code that records an outcome must authorize the caller for the record and its tenant itself. Code in a resource runs in a trusted context and skips table permissions, so reading the record there authorizes nothing: check that the caller may report on this ticket before calling a function like `recordRoute`.
- The field holds the latest decision only. A later write that carries the source replaces it, and a `null` source or a delete leaves the previous decision unreferenced; capture the id with the action you take if the outcome arrives later.
- Association is best effort, not atomic: the decision is committed before the record, so a write that fails after its decision (validation, a conflict, an abort) leaves an unreferenced decision row. Unreferenced rows expire with the 365-day retention, and a record can outlive its decision, in which case `getDecision` returns nothing and `recordOutcome` returns `404`.
- Decisions replicate separately from records, so on another node a freshly replicated record can name a decision that has not arrived yet; retry on `404`, or record the outcome on the node that made the decision.
- Existing records gain a `decision` value only when a later write decides again. Deploy the new version to every node that accepts writes before adding `decision:` to a schema: an older node rejects the argument.

### `@createdTime`

Automatically assigns a creation timestamp (Unix epoch milliseconds) to the attribute when a record is created.

```graphql
type Event @table {
	id: Long @primaryKey
	createdAt: Long @createdTime
}
```

### `@updatedTime`

Automatically assigns a timestamp (Unix epoch milliseconds) each time the record is updated.

```graphql
type Event @table {
	id: Long @primaryKey
	updatedAt: Long @updatedTime
}
```

### `@expiresAt`

<VersionBadge type="changed" version="v5.5.0" /> Deprecated. Give each record its expiry with `context.expiresAt` on the write (see the [source `get` context](../resources/resource-api.md#source-get--controlling-timestamp-and-expiration), or the `expiresAt` of an insert or upsert operation), or give the table an [`expiration`](#table). Harper logs a warning when a schema declares `@expiresAt`.

Marks a field as the record's absolute expiration time (Unix epoch milliseconds). Each write copies the field into the record's expiry, which is what Harper reads: once that time has passed, the record is hidden from `get` and subscriptions, and the next cleanup scan removes it. Useful for session, token, or per-record cache-entry tables where each record carries its own expiry.

```graphql
type Session @table {
	id: ID @primaryKey
	token: String
	expiresAt: Long @expiresAt
}
```

The `@expiresAt` field is authoritative over the table-level [`expiration`](#table) default, in both directions — a per-record value may extend a record's expiration past (since 5.2), or expire it before, the table default. When a record omits the field, the table default (if any) applies. An expiry on the write itself (`context.expiresAt`) wins over the field. `-1` there leaves the record's expiry empty: the record never expires if its field is empty too, and otherwise takes the field's at the next cleanup scan (below).

- The field must be an absolute timestamp (Unix epoch milliseconds), not a duration. Negative values are ignored and fall back to the table default.
- A full-record `put` that omits the field **clears** it (the record then follows the table default, or never expires if there is none). A `patch` of other fields preserves it — so a session-renewal write must re-include `expiresAt`.
- On caching tables (with a [source](../resources/resource-api.md#sourcedfromresource-options)), set the per-record TTL via `context.expiresAt` in the source `get()` rather than an `@expiresAt` field.
- `@expiresAt` does not hide expired records from search results; they remain until the cleanup scan removes them, so filter on the expiry field in the query if needed (for example `?expiresAt=gt=<now>`).
- The cleanup scan runs every [`scanInterval`](#table) seconds when one is set, every quarter of `expiration` plus `eviction` when the table has those, and otherwise once a day, so a record can stay on disk that long after it expires.
- <VersionBadge type="changed" version="v5.5.0" /> The field is indexed only when it is also declared [`@indexed`](#indexed). Before 5.5 `@expiresAt` indexed it implicitly; add `@indexed` to keep filtering or sorting on it through an index.
- A record whose expiry is empty but whose field holds a timestamp gets that timestamp as its expiry at the table's next cleanup scan, or is removed then if it has passed. Until that scan it does not expire. Records written before 5.2 are such records, since earlier builds kept the expiry only in the field, and so is a record written with `expiresAt: -1` that has a field value. Adding `@expiresAt` to an existing table applies it to the records already stored the same way. To keep a record from expiring, leave the field empty.
- To move off the directive, keep it until each node has run the table's cleanup scan on 5.5 or later (a short `scanInterval` makes that sooner), so the records written before 5.2 get their expiry, then remove it and set `context.expiresAt` on each write. Records already written keep their expiry and the table keeps its cleanup scan.

### `@hidden` (Field Directive)

Suppresses the field from MCP tool descriptors and the OpenAPI document. The attribute still exists in the table and can be returned through every surface on which the table is reachable (REST GET, MQTT, and GraphQL when exported, plus SQL and the Operations API), subject to the user's field permissions. Use this for fields that should not appear in generated specs or tool schemas, not to restrict data access.

```graphql
type Customer @table {
	id: Long @primaryKey
	name: String

	"""
	Internal — do not surface to external consumers.
	"""
	creditScore: Int @hidden
}
```

`@hidden` is a metadata-visibility directive, not access control: `attribute_permissions` on roles remains the field-level data-access enforcement mechanism. To prevent a role from reading a field value, configure `attribute_permissions` as a whitelist: list every permitted field and omit the restricted field (or list it with `read: false`). Also account for the [filter side-channel on exported Resources](../users-and-roles/overview.md#filter-side-channel-for-read-restricted-attributes).

### `@deprecated`

<VersionBadge version="v5.5.0" />

Marks a field as deprecated, so API consumers and generated clients can move off it before it is removed. This is the GraphQL specification's `@deprecated` directive, with an optional `sunset` argument added by Harper.

```graphql
type Product @table @export {
	sku: String! @primaryKey
	title: String
	name: String @deprecated(reason: "renamed to title", sunset: "2027-06-01")
	legacyCode: String @deprecated
}
```

- `reason` - Optional. Why the field is deprecated and what to use instead.
- `sunset` - Optional. The date after which the field may be removed, as an ISO 8601 date such as `2027-06-01`.

An argument given as `null` is the same as leaving it out, and a `@deprecated` with no `reason` stores none: Harper does not fill in the specification's default text. Harper's `schema.graphql` declares the `sunset` argument, so editors that validate against it accept it.

The field reads, writes, and indexes as before. The declaration is kept on the attribute as `deprecated: { reason, sunset }` in `Table.attributes`, and survives restarts. A node that has the table only from a cluster peer's definition keeps the deprecation it first received; a later change reaches it when that node loads the schema itself, as with a field's description. A table's own fields also carry it in [`Table.properties`](../resources/resource-api.md#static-properties-recordstring-jsonschemafragment), as `deprecated: true` with `deprecationReason` and `sunset`. The [OpenAPI document](#openapi-specification) and MCP tool schemas mark the property `deprecated: true` and append the reason and sunset to its description; the OpenAPI document also marks the field's query parameter `deprecated`.

A `sunset` that is not a valid date fails the schema load. Other mistakes are logged as warnings with the field and its location, and the rest of the declaration applies: an argument other than `reason` and `sunset` is ignored, as is a `reason` that is not a string, and a repeated argument or directive keeps the first. On the primary key, which clients must keep sending, `@deprecated` is ignored with a warning.

## Relationships

<VersionBadge version="v4.3.0" />

The `@relationship` directive defines how one table relates to another through a foreign key. Relationships enable join queries and allow related records to be selected as nested properties in query results.

### `@relationship(from: attribute)` — many-to-one or many-to-many

The foreign key is in this table, referencing the primary key of the target table.

```graphql
type RealityShow @table @export {
	id: Long @primaryKey
	networkId: Long @indexed # foreign key
	network: Network @relationship(from: networkId) # many-to-one
	title: String @indexed
}

type Network @table @export {
	id: Long @primaryKey
	name: String @indexed # e.g. "Bravo", "Peacock", "Netflix"
}
```

Query shows by network name:

```http
GET /RealityShow?network.name=Bravo
```

If the foreign key is an array, this establishes a many-to-many relationship (e.g., a show with multiple streaming homes):

```graphql
type RealityShow @table @export {
	id: Long @primaryKey
	networkIds: [Long] @indexed
	networks: [Network] @relationship(from: networkIds)
}
```

### `@relationship(to: attribute)` — one-to-many or many-to-many

The foreign key is in the target table, referencing the primary key of this table. The result type must be an array.

```graphql
type Network @table @export {
	id: Long @primaryKey
	name: String @indexed # e.g. "Bravo", "Peacock", "Netflix"
	shows: [RealityShow] @relationship(to: networkId) # one-to-many
	# shows like "Real Housewives of Atlanta", "The Traitors", "Vanderpump Rules"
}
```

### `@relationship(from: attribute, to: attribute)` — foreign key to foreign key

Both `from` and `to` can be specified together to define a relationship where neither side uses the primary key — a foreign key to foreign key join. As with the `to`-only form above, the result type must be an array: Harper resolves it by searching the target table's `to` attribute for matches, using this record's `from` attribute (instead of its primary key) as the search value.

```graphql
type OrderItem @table @export {
	id: Long @primaryKey
	orderId: Long @indexed
	productSku: Long @indexed
	products: [Product] @relationship(from: productSku, to: sku) # matches products by sku, not primary key
}

type Product @table @export {
	id: Long @primaryKey
	sku: Long @indexed
	name: String
}
```

Schemas can also define self-referential relationships, enabling parent-child hierarchies within a single table.

## Computed Properties

<VersionBadge version="v4.4.0" />

The `@computed` directive marks a field as derived from other fields at query time. Computed properties are not stored in the database but are evaluated when the field is accessed.

```graphql
type Product @table {
	id: Long @primaryKey
	price: Float
	taxRate: Float
	totalPrice: Float @computed(from: "price + (price * taxRate)")
}
```

The `from` argument is a JavaScript expression that can reference other record fields.

Computed properties can also be defined in JavaScript for complex logic:

```graphql
type Product @table {
	id: Long @primaryKey
	totalPrice: Float @computed
}
```

```javascript
tables.Product.setComputedAttribute('totalPrice', (record) => {
	return record.price + record.price * record.taxRate;
});
```

Computed properties are not included in query results by default — use `select` to include them explicitly.

Computed properties that read other tables use the same [trusted server-side authorization context](../components/javascript-environment.md#tables) as other direct `tables` or `databases` calls. Do not expose protected cross-read data through a computed property when access depends on the caller.

### Computed Indexes

Computed properties can be indexed with `@indexed`, enabling custom lookup strategies such as composite keys. Use [`@fullText`](#fulltext) for native BM25-ranked text search and an HNSW `[Float]` field for vector indexing. The following computed secondary index splits a comma-separated string:

```graphql
type Product @table {
  id: Long @primaryKey
  tags: String
  tagsSeparated: String[] @computed(from: "tags.split(/\\s*,\\s*/)") @indexed
}
```

When using a JavaScript function for an indexed computed property, use the `version` argument to ensure re-indexing when the function changes. An indexed computed property resolved by JavaScript cannot be replicated by [dedicated replication threads](../replication/overview.md#dedicated-replication-threads); use `from` expressions instead, or keep `replication.threads: 0`:

```graphql
type Product @table {
	id: Long @primaryKey
	totalPrice: Float @computed(version: 1) @indexed
}
```

Increment `version` whenever the computation function changes. Failing to do so can result in an inconsistent index.

## Vector Indexing

<VersionBadge version="v4.6.0" />

Use `@indexed(type: "HNSW")` to create a vector index using the Hierarchical Navigable Small World algorithm, designed for fast approximate nearest-neighbor search on high-dimensional vectors.

```graphql
type Document @table {
	id: Long @primaryKey
	textEmbeddings: [Float] @indexed(type: "HNSW")
}
```

Embedding vectors can also be computed automatically at write time from a text field with the [`@embed` directive](#embed), which creates the HNSW index implicitly.

Query by nearest neighbors using the `sort` parameter:

```javascript
let results = Document.search({
	sort: { attribute: 'textEmbeddings', target: searchVector },
	limit: 5,
});
```

HNSW can be combined with filter conditions:

```javascript
let results = Document.search({
	conditions: [{ attribute: 'price', comparator: 'lt', value: 50 }],
	sort: { attribute: 'textEmbeddings', target: searchVector },
	limit: 5,
});
```

<VersionBadge type="changed" version="v5.2.0" /> — Conditions combined with a vector sort are evaluated _during_ graph traversal (predicate-aware search): the search keeps exploring until it has enough _matching_ nearest neighbors, instead of finding the nearest candidates first and then dropping the ones that fail the filter. With a selective filter this is the difference between a full result set and an under-filled one. When a companion condition is very selective, Harper instead computes exact distances over just the records matching that condition, which is both exact and faster than traversing the graph.

### Filtered Vector Search with a Function Predicate

<VersionBadge version="v5.2.0" />

A `vectorFilter` function on the query participates in the traversal the same way, for predicates that are not expressible as conditions:

```javascript
let results = Document.search(
	{
		sort: { attribute: 'textEmbeddings', target: searchVector },
		vectorFilter: (record) => record.tenantId === context.user.tenantId && record.status === 'published',
		limit: 10,
	},
	context
);
```

`vectorFilter` is available from the JavaScript API only (it cannot be expressed in a REST query string). The function receives the candidate record and must return a boolean — `true` to include the record in results, `false` to exclude it (it still routes traversal either way). It must be synchronous, side-effect free, and fast — it can run once per candidate record visited during traversal (verdicts are memoized per query). Records passed to it are frozen.

### Row-Level Access Control with Explicit Filters

<VersionBadge version="v5.2.0" />

Use a `rowFilter` function on a search target or subscription request when access depends on each record. Attach the filter in an operation override after deciding that the request itself is allowed to proceed. This keeps authorization ahead of query planning and table scans while still filtering the returned or delivered rows:

```javascript
function canReadReport(record, context) {
	const user = context.user;
	if (user?.role?.permission?.super_user) return true;
	return user?.username != null && record.ownerId != null && record.ownerId === user.username;
}

export class Reports extends tables.Reports {
	get(target) {
		const context = this.getContext();
		if (target.isCollection) {
			target.rowFilter = canReadReport;
		} else if (!canReadReport(this, context)) {
			return new Response(null, { status: 404 });
		}
		return super.get(target);
	}

	search(target) {
		target.rowFilter = canReadReport;
		return super.search(target);
	}

	subscribe(request) {
		request.rowFilter = canReadReport;
		return super.subscribe(request);
	}
}
```

`rowFilter` is available only from the JavaScript API; clients cannot set it through REST or QUERY request data. It receives the candidate record and the live request or subscription context. It must be synchronous, side-effect free, and fast. Ordinary object and array records are passed as shallow read-only views. Throwing an error or returning a promise aborts a query; on a subscription it terminates the stream. The filter is enforced across normal index and range searches, OR queries, HNSW traversal, source-revalidated records, subscription snapshots, and live row events.

`rowFilter` does not apply to a direct primary-key `get`. The example performs that check in `get()` after the default instance-loading flow has loaded the record. It therefore assumes the default `loadAsInstance` behavior. A false-mode handler must explicitly load any record data it needs before making the same decision.

For vector queries, `rowFilter` participates in HNSW traversal. A caller therefore receives the k nearest _matching_ records rather than "nearest k, minus filtered records." `rowFilter` can apply to every candidate visited; prefer indexed query conditions for predicates that can be expressed declaratively.

On a non-owner for a sharded table, invalidation values contain only the local index projection. A `rowFilter` on an unindexed field therefore sees it as missing, so a negated predicate can pass; do not use one to decide whether a subscriber may learn a record's id or indexed fields. See the [subscription limitation](../replication/residency.md#subscription-filters).

`rowFilter` applies only when a non-raw `put` or `invalidate` event carries a row value. Delete tombstones, value-less invalidations, raw events, and published messages may not contain the complete current record. A subscription that needs such events can also provide an `eventFilter`:

```javascript
subscribe(request) {
	request.rowFilter = canReadReport;
	request.eventFilter = (event, context) => {
		const rowEvent = event.type === 'put' || event.type === 'invalidate';
		if (!request.rawEvents && rowEvent && event.value != null) return true;
		const username = context.user?.username;
		const ownerPrefix = username == null ? null : `${encodeURIComponent(username)}:`;
		return (
			ownerPrefix != null &&
			(rowEvent || event.type === 'delete') &&
			String(event.id).startsWith(ownerPrefix)
		);
	};
	return super.subscribe(request);
}
```

This example assumes report IDs are created with the same `encodeURIComponent(username) + ':'` owner prefix, allowing value-less events to be authorized without loading the deleted or invalidated record. Encoding the owner segment prevents one username from being a raw string prefix of another owner's IDs.

`eventFilter` receives a shallow read-only view of every non-control event and the live context. It has the same synchronous and fail-closed requirements as `rowFilter` and is composed with it for authoritative row events. When a subscription has a `rowFilter`, non-row events are withheld unless an `eventFilter` explicitly accepts them. Transaction and reload control events continue to pass so the subscription remains coherent.

Live subscriptions are periodically re-authorized with a freshly loaded user. A user that a component's `server.getUser` override builds from a password, a token or an MQTT-over-TLS client certificate for a name with no `hdb_user` record is not reloaded: the recheck runs `allowRead` against the user it admitted, and the subscription ends when the connection closes, or at the user's `authExpiresAt` (epoch seconds) if the override sets one. Any other principal with no role is revoked, including after `drop_user`, except a client authenticated by a certificate that names no `hdb_user`, that arrived with no role, and that `server.getUser` returned as a plain object, as the built-in one does: `allowRead` alone admitted it, so `allowRead` alone rechecks it, until a recheck finds an `hdb_user` record for that name. From then on its connection needs a role, even if the record is dropped; a new connection is admitted afresh. This recheck reruns the operation-level `allowRead` grant, and it also ends the subscription once the user's role can no longer read a stored attribute it could read when the subscription was admitted ([attribute-level rules](../users-and-roles/overview.md#important-rules)), even if an `allowRead` override still admits the user. A subscription such an override admitted while the role had no read on the table ends once the role gains attribute-level read there. The recheck does not call a custom `subscribe()` override again. The `rowFilter` and `eventFilter` callbacks receive the refreshed context for subsequent events. If an application-specific connection grant must terminate an existing stream when revoked, keep that revocable grant in an `allowRead` override composed with `super.allowRead`; admission logic that runs only in `subscribe()` cannot provide that teardown behavior.

The legacy `allowRead`, `allowUpdate`, `allowCreate`, and `allowDelete` hooks are deprecated operation-level gates. When permission checking is active, Harper's standard instance flow evaluates the relevant hook once for the operation rather than once per row. Built-in table handlers with `loadAsInstance = false` likewise use one request/collection-scoped verdict; custom false-mode handlers remain responsible for authorization unless they delegate to those built-in handlers.

Put application authorization and access-control decisions that need the complete target and context in operation overrides such as `get`, `put`, and `delete`. Collection operation overrides run before query planning or table scans and can attach a `rowFilter` or indexed conditions when an admitted request needs row-level narrowing. In the default single-record `get` flow, the record instance is loaded before the operation override runs, so its fields are available through `this`.

See the [`RequestTarget`](../resources/resource-api.md#requesttarget) and [`SubscriptionRequest`](../resources/resource-api.md#subscriptionrequest-options) references for the filter properties.

### Tuning Filtered Traversal

Filtered traversal is bounded by a visit budget of `ef * filterExpansion` nodes (`filterExpansion` defaults to 24). If the budget is exhausted before the result list fills — which happens when the filter matches only a tiny fraction of records — the search returns the matches found so far rather than erroring. Both knobs can be set per query:

```javascript
let results = Document.search(
	{
		sort: { attribute: 'textEmbeddings', target: searchVector, ef: 200, filterExpansion: 40 },
		vectorFilter: (record) => record.category === 'rare',
		limit: 10,
	},
	context
);
```

Raise `filterExpansion` (or `ef`) to trade latency for recall under selective function predicates. Condition-based filters rarely need tuning: very selective conditions are automatically diverted to the exact-scan strategy instead of graph traversal.

### Filtering by Distance Threshold

To return only records whose distance to a target vector is below a threshold, place `target` directly on the condition (alongside `comparator` and `value`). This returns matches within the threshold without using `sort`:

```javascript
let results = Document.search({
	conditions: {
		attribute: 'textEmbeddings',
		comparator: 'lt',
		value: 0.1,
		target: searchVector,
	},
});
```

This form is useful when you want to bound result quality by a similarity cutoff rather than ranking by similarity.

<VersionBadge type="changed" version="v5.4.0" /> A threshold condition can sit beside other conditions and inside [relationship conditions](../resources/resource-api.md#conditions-on-a-to-many-relationship), on a path such as `['product', 'textEmbeddings']` or in `products[...]`. When another condition drives the search, each candidate is checked against its exact distance in the condition's metric, so every returned record is within the threshold. When the threshold drives the search, it is answered by the index and, like a vector sort, returns at most `ef` candidates. Wherever it sits, a threshold condition needs `target` and an `lt` or `le` comparator; any other comparator with `target` is rejected with a 400.

### Selecting the Distance

Use the special `$distance` field in `select` to include the computed distance from the target vector in returned records:

```javascript
let results = Document.search({
	select: ['name', '$distance'],
	sort: { attribute: 'textEmbeddings', target: searchVector },
	limit: 5,
});
```

`$distance` is available in both `sort`-based ranking and `conditions`-based threshold queries. It is not set by a threshold condition that another condition drives, or by one on a relationship path; add a `sort` on the vector with the same `target` to select it for the queried table's own vector.

### Searching by Text

<VersionBadge version="v5.5.0" />

On an attribute with [`@embed`](#embed), a `sort` can carry `text` instead of `target`. Harper embeds the text with that attribute's model as a search query (`inputType: 'query'`; the write side embeds documents with `'document'`), then runs the same nearest-neighbor search with the resulting vector:

```javascript
let results = Document.search({
	select: ['title', '$distance'],
	sort: { attribute: 'embedding', text: 'what is harper?' },
	limit: 5,
});
```

The operations API takes the same `sort` on `search_by_value` and `search_by_conditions`:

```json
{
	"operation": "search_by_value",
	"database": "data",
	"table": "Document",
	"attribute": "id",
	"value": "*",
	"sort": { "attribute": "embedding", "text": "what is harper?" },
	"get_attributes": ["title", "$distance"],
	"limit": 5
}
```

- `text` must be a non-empty string, and one search embeds at most 8 texts. A sort with both `text` and `target`, a `model` key, or `text` on an attribute without `@embed` or without a vector index (including one reached through a relationship) is rejected with a 400, before the model is called. So is `text` in the `sort` of a relationship in the `select`; sort those by `target`. The model is always the attribute's own, because vectors from another model do not compare with the stored ones.
- A failure to compute the embedding fails the search with a 502, or with a 400 when the text is too long for the model. The error's `cause` holds the model's error for code that calls `search()` directly. REST reads (`GET`, `HEAD`, `QUERY`) and `search_by_conditions` wait for the embedding before they send a status, so this failure, or an error the search raises as it opens, is the response's status rather than a cut-off stream. An error the index raises once the search is open, such as a native index still behind after `waitForIndexMilliseconds`, still ends a streamed response, as it does for a search by `target`. A condition on an undefined attribute or with an invalid operator is refused before the model is called, as is an undefined or unindexed sort head that has nothing else to lead, and so, in a search with no conditions, is what its leading vector index refuses (a `descending` order, a `distance` a `nativePlane` index does not use, or an out-of-range index wait). A failure found only as the search runs, such as an unknown comparator or a condition its index cannot answer, still costs the call, and is the response's status.
- Every search with `text` calls the model. Read permission on the table is enough to run one. Code that repeats one query can embed it once with [`models.embed(text, { model, inputType: 'query' })`](../models/api.md#embed), using the attribute's `@embed` model, and pass `Array.from(vector)` as `target`.
- Outside a transaction you opened, the search reads from a snapshot taken after the text is embedded, so a slow model call holds none open. Inside one, it reads in that transaction, like any search. Iterate its results with `for await`, and `await` the plan of an `explain: true` search.
- A threshold condition (`comparator: 'lt'`) still needs a `target`. A text sort can not be combined with a condition on its own attribute, which would order the search in its place.
- A custom embedder set with `setEmbedAttribute` must produce vectors in the same space as the attribute's model, since search embeds the text with that model.

### Per-Query Search Options

The `sort` descriptor (and threshold condition) accepts options that tune an individual query:

```javascript
let results = Document.search({
	sort: { attribute: 'textEmbeddings', target: searchVector, distance: 'dotProduct', ef: 200 },
	limit: 5,
});
```

- `distance` — overrides the index's distance function for this query: `"cosine"`, `"euclidean"`, or `"dotProduct"` (`dotProduct` <VersionBadge version="v5.1.0" />).
- `ef` <VersionBadge version="v5.1.0" /> — overrides the search exploration budget for this query. Higher values improve recall at the cost of latency.

<VersionBadge type="changed" version="v5.1.0" /> — When a query passes no `ef` and the index does not explicitly configure `efConstructionSearch` (or `efConstruction`), the search budget auto-scales with the size of the index, so recall holds as the table grows instead of decaying with a fixed budget.

### HNSW Parameters

| Parameter              | Default           | Description                                                                                                                                              |
| ---------------------- | ----------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `distance`             | `"cosine"`        | Distance function: `"cosine"` (negative cosine similarity), `"euclidean"`, or `"dotProduct"` (added in v5.1.0)                                           |
| `efConstruction`       | `100`             | Max nodes explored during index construction. Higher = better recall, lower = better performance                                                         |
| `M`                    | `16`              | Preferred connections per graph layer. Higher = more space, better recall for high-dimensional data                                                      |
| `optimizeRouting`      | `0.5`             | Heuristic aggressiveness for omitting redundant connections (0 = off, 1 = most aggressive)                                                               |
| `mL`                   | computed from `M` | Normalization factor for level generation                                                                                                                |
| `efConstructionSearch` | auto-scaled       | Max nodes explored during search. When unset, auto-scales with index size (see above); setting it (or `efConstruction`, which seeds it) fixes the budget |
| `quantization`         | —                 | `"int8"` stores vectors quantized to int8 (added in v5.1.0, see below)                                                                                   |
| `filterExpansion`      | `24`              | Visit-budget multiplier for filtered (predicate-aware) search: a filtered query visits at most `ef * filterExpansion` nodes (added in v5.2.0, see above) |

Example with custom parameters:

```graphql
type Document @table {
	id: Long @primaryKey
	textEmbeddings: [Float] @indexed(type: "HNSW", distance: "euclidean", optimizeRouting: 0, efConstructionSearch: 100)
}
```

Note: this parameter was previously documented as `efSearchConstruction`; the option name Harper reads is `efConstructionSearch`.

<VersionBadge type="changed" version="v5.1.0" /> — Changing `efConstructionSearch` on an existing index no longer triggers a rebuild; it only affects searches. Structural parameters (`distance`, `M`, `efConstruction`, `quantization`) still rebuild the index when changed.

### Vector Quantization

<VersionBadge version="v5.1.0" />

`quantization: "int8"` stores the index's vectors quantized to 8-bit integers, substantially reducing index size and memory traffic:

```graphql
type Document @table {
	id: Long @primaryKey
	textEmbeddings: [Float] @indexed(type: "HNSW", quantization: "int8")
}
```

Graph navigation runs on the quantized (approximate) distances. For nearest-neighbor `sort` queries, Harper re-ranks the results against the full-precision vectors stored on the records, restoring exact ordering and exact `$distance` values. Distance-threshold (`lt`/`le`) queries currently filter on the approximate distance.

## Field Types

Harper supports the following field types:

| Type       | Description                                                                                    |
| ---------- | ---------------------------------------------------------------------------------------------- |
| `String`   | Unicode text, UTF-8 encoded                                                                    |
| `Int`      | 32-bit signed integer (−2,147,483,648 to 2,147,483,647)                                        |
| `Long`     | 54-bit signed integer (−9,007,199,254,740,992 to 9,007,199,254,740,992)                        |
| `Float`    | 64-bit double precision floating point                                                         |
| `BigInt`   | Integer up to ~300 digits. Note: distinct JavaScript type; handle appropriately in custom code |
| `Boolean`  | `true` or `false`                                                                              |
| `ID`       | String; indicates a non-human-readable identifier                                              |
| `Any`      | Any primitive, object, or array                                                                |
| `Date`     | JavaScript `Date` object                                                                       |
| `Bytes`    | Binary data as `Buffer` or `Uint8Array`                                                        |
| `Blob`     | Binary large object; designed for streaming content >20KB                                      |
| `FullText` | Query-only full-text index declaration; valid only with `@fullText` and never stored           |

Added `FullText` in v5.3.0

Added `BigInt` in v4.3.0

Added `Blob` in v4.5.0

### Large integers: `Long` vs `BigInt`

Despite the name, `Long` is bounded by the JavaScript safe-integer range — values must satisfy `|value| < 2^53` (9,007,199,254,740,991, i.e. `Number.MAX_SAFE_INTEGER`). A `Long` attribute rejects integers beyond that range, so it is not a full 64-bit type.

For true 64-bit integers — IDs, counters, or timestamps that can exceed 2^53 — use `BigInt`, and send the value as an actual bigint (for example, via CBOR or MessagePack) rather than a JSON number. A JSON number above 2^53 has already lost precision before Harper receives it, so the larger value cannot be recovered. `BigInt` attributes, including `@indexed` range queries, store and order distinct values above 2^53 correctly.

Arrays of a type are expressed with `[Type]` syntax (e.g., `[Float]` for a vector).

### Bytes in JSON and CSV

<VersionBadge type="changed" version="v5.5.0" />

JSON and CSV have no binary type. `export_local` and `export_to_s3` write each binary property of a record, and each binary element of an array property, as `{"$base64": "<base64 text>"}`, and an empty value as `{"$base64": ""}`, so an empty value stays distinct from `null`. In CSV the cell holds that JSON text.

Every write to a `Bytes` attribute (`insert`, `update`, `upsert`, REST, `csv_data_load`, `csv_file_load`, `csv_url_load`, `import_from_s3`) decodes the form, so an export loads back with the same bytes. A write also accepts the forms earlier exports used, `{"type": "Buffer", "data": [65, 66]}` and `{"0": 65, "1": 66}`. A malformed `$base64` string, a byte outside 0–255, or any other object is rejected with a `400`. A CSV load decodes a cell that is one of these forms before it writes any row, so a malformed cell fails the whole load.

A plain string written to a `Bytes` attribute is still stored as its UTF-8 bytes. It is not decoded as base64, even when it is valid base64.

Only declared `Bytes` attributes decode the form on import (a `[Bytes]` attribute decodes each element). A binary value in an `Any` attribute is exported in the same form but loads back as the object. A binary value nested in an object property is exported in an older form, `{"type": "Buffer", "data": [...]}` for a `Buffer` and `{"0": 65, ...}` (`{}` when empty) for another `Uint8Array`. A `Bytes` property of that object decodes these forms when the table is defined in code and the object attribute lists its properties, for example `{ name: 'envelope', type: 'Object', properties: [{ name: 'payload', type: 'Bytes' }] }`. A nested type declared in a GraphQL schema (`type Envelope { payload: Bytes }` used as a field of a `@table` type) does not decode them yet: the nested attribute carries no properties at runtime ([harper#4155](https://github.com/HarperFast/harper/issues/4155)), so the write stores the object as given.

A `Bytes` primary key is not decoded on import, because an object is never accepted as a record id.

A CSV cell that is exactly one of these forms, including `{}` for empty bytes, is decoded in a CSV load, so a cell that held the literal text of one of them is now loaded as the bytes it encodes.

### Blob Type

<VersionBadge version="v4.5.0" />

`Blob` fields are designed for large binary content. Harper's `Blob` type implements the [Web API `Blob` interface](https://developer.mozilla.org/en-US/docs/Web/API/Blob), so all standard `Blob` methods (`.text()`, `.arrayBuffer()`, `.stream()`, `.slice()`) are available. Unlike `Bytes`, blobs are stored separately from the record, support streaming, and do not need to be held entirely in memory. Use `Blob` for content typically larger than 20KB (images, video, audio, large HTML, etc.).

See [Blob usage details](#blob-usage) below.

#### Blob Usage

Declare a blob field:

```graphql
type MyTable @table {
	id: Any! @primaryKey
	data: Blob
}
```

Create and store a blob using [`createBlob()`](./api.md#createblobdata-options):

```javascript
let blob = createBlob(largeBuffer);
await MyTable.put({ id: 'my-record', data: blob });
```

Retrieve blob data using standard Web API `Blob` methods:

```javascript
let record = await MyTable.get('my-record');
let buffer = await record.data.bytes(); // ArrayBuffer
let text = await record.data.text(); // string
let stream = record.data.stream(); // ReadableStream
```

Blobs support asynchronous streaming, meaning a record can reference a blob before it is fully written to storage. Use `saveBeforeCommit: true` to wait for full write before committing:

```javascript
let blob = createBlob(stream, { saveBeforeCommit: true });
await MyTable.put({ id: 'my-record', data: blob });
```

Any string or buffer assigned to a `Blob` field in a `put`, `patch`, or `publish` is automatically coerced to a `Blob`.

When returning a blob via REST, register an error handler to handle interrupted streams:

```javascript
export class MyEndpoint extends MyTable {
	static async get(target) {
		const record = await super.get(target);
		let blob = record?.data;
		if (!blob) return record;
		blob.on('error', () => {
			MyTable.invalidate(target);
		});
		return { status: 200, headers: {}, body: blob };
	}
}
```

## Dynamic Schema Behavior

When a table is created through the Operations API or Studio without a schema definition, it follows dynamic schema behavior:

- Attributes are reflexively created as data is ingested
- All top-level attributes are automatically indexed
- Records automatically get `__createdtime__` and `__updatedtime__` audit attributes

Dynamic schema tables are additive — new attributes are added as new data arrives. Existing records will have `null` for any newly added attributes.

Use `create_attribute` and `drop_attribute` operations to manually manage attributes on dynamic schema tables. See the [Operations API](../operations-api/operations.md#databases--tables) for details.

## OpenAPI Specification

Tables exported with `@export` are described via an `/openapi` endpoint on the main HTTP server associated with the REST service (default port 9926).

```http
GET http://localhost:9926/openapi
```

This provides an OpenAPI 3.x description of all exported resource endpoints. The endpoint is a starting guide and may not cover every edge case.

## Renaming Tables

Harper does **not** support renaming tables. Changing a type name in a schema definition creates a new, empty table — the original table and its data are unaffected.

## Related Documentation

- [JavaScript API](./api.md) — `tables`, `databases`, `transaction()`, and `createBlob()` globals for working with schema-defined tables in code
- [Data Loader](./data-loader.md) — Seed tables with initial data alongside schema deployment
- [REST Querying](../rest/querying.md) — Querying tables via HTTP using schema-defined attributes and relationships
- [Resources](../resources/resource-api.md) — Extending table behavior with custom application logic
- [Storage Algorithm](./storage-algorithm.md) — How Harper indexes and stores schema-defined data
- [Configuration](../configuration/options.md) — Component configuration for schemas
