---
title: Resource API
sidebar_position: 20
sidebar_label: 'Resource API'
---

<!-- Source: versioned_docs/version-4.7/reference/resources/index.md (primary) -->
<!-- Source: versioned_docs/version-4.7/reference/resources/instance-binding.md (legacy V1 behavior) -->
<!-- Source: versioned_docs/version-4.7/reference/resources/migration.md (migration examples) -->
<!-- Source: release-notes/v4-tucker/4.2.0.md (Resource API introduction) -->
<!-- Source: release-notes/v4-tucker/4.3.0.md (CRDT support) -->
<!-- Source: release-notes/v4-tucker/4.4.0.md (Response object, computed properties) -->
<!-- Source: release-notes/v4-tucker/4.5.0.md (property forwarding, Table.getRecordCount) -->
<!-- Source: release-notes/v4-tucker/4.6.0.md (Resource API V2 upgrades) -->

# Resource API

<VersionBadge version="v4.2.0" />

The Resource API provides a unified JavaScript interface for accessing, querying, modifying, and subscribing to data resources in Harper. Tables extend the base `Resource` class, and all resource interactions — whether from HTTP requests, MQTT messages, or application code — flow through this interface.

A Resource class represents a collection of entities/records with methods for querying and accessing records and inserting/updating records. Instances of a Resource class represent a single record that can be modified through various methods or queries. A Resource instance holds the primary key/identifier and any pending updates to the record, so any instance methods can act on the record and have full access to this information during execution.

Resource classes have static methods that directly map to RESTful methods or HTTP verbs (`get`, `put`, `patch`, `post`, `delete`), which can be called to interact with records, with general create, read, update, and delete capabilities. And these static methods can be overridden for defining custom API endpoint handling.

## Resource Static Methods

Static methods are defined on a Resource class and are the preferred way to interact with tables and resources from application code. When invoked through an external request path, they handle transaction setup, access checks, and request parsing automatically. Direct calls from server-side code run in a trusted context and do not automatically apply the caller's role permissions; see [Server-side table reads](../components/javascript-environment.md#tables). These methods also map to RESTful HTTP verbs and can be overridden to define custom behavior for requests.

### `static loadAsInstance?: boolean`

> **New v5 code does not need this flag.** It is a v4-era compatibility flag that selects between two behavioral modes for a resource's **instance** methods. It has no effect on a static method you define yourself.
>
> When you override a static verb (`static get`, `static post`, …), your method _replaces_ Harper's built-in dispatch — including the code that reads `loadAsInstance`. Your static method always receives `(target, data)`, so the flag is irrelevant to it. This is a large part of why static methods are the recommended shape for custom endpoints: they sidestep the flag entirely.
>
> The flag does still apply in v5 to the legacy pattern of defining REST-mirroring **instance** verbs (instance `get`, `put`, `patch`, `post`, `delete`, `publish`, `search`), where it selects the argument order those methods receive and whether the record is preloaded onto the instance. Because that behavior is live rather than inert, **`static loadAsInstance = false;` cannot simply be deleted** from an existing resource — dropping the line reverses the argument order for those instance methods and will break them. Remove it only as part of converting them to static methods.
>
> The two modes are documented in full in the v4 reference — see [API Versions](../../reference_versioned_docs/version-v4/resources/resource-api.md#api-versions).
>
> For new code, prefer static methods and omit the flag. Reserve instance methods for record mutation via `update()` and for `validate()` — see [Resource Instance Methods](#resource-instance-methods).

---

### `get(target: RequestTarget | Id | Query, context?: Resource | Context): Promise<object> | ExtendedIterable`

Retrieves a record by primary key, or queries for records when given a `Query` object or a collection `RequestTarget`.

```javascript
// By primary key
const product = await Product.get(34);

// By query object with select
const product = await Product.get({ id: 34, select: ['name', 'price'] });

// Iterate a collection query
for await (const record of Product.get({ conditions: [{ attribute: 'inStock', value: true }] })) {
	// ...
}
```

The default `get` method returns a `RecordObject` — a frozen plain object with the record's properties plus `getUpdatedTime()` and `getExpiresAt()`. The record object is immutable because it represents the current state of the record in the database.

`get` is also called for HTTP GET requests and is always called with a `RequestTarget` as the `target` parameter. When the request targets a single record (e.g. `/Table/some-id`), the default `get` returns a single record object. When the request targets a collection (e.g. `/Table/?name=value`), the `target.isCollection` property is `true` and the default behavior calls `search()`, returning an `ExtendedIterable`.

```javascript
class MyResource extends Resource {
	static get(target) {
		const id = target.id; // primary key from URL path
		const param = target.get('param1'); // query string param
		const path = target.pathname; // path relative to resource
		return super.get(target); // default: return the record
	}
}
```

If you want a modified object from this record, you can copy the record and change properties:

```javascript
	static async get(target) {
		const record = await super.get(target);
		return { ...record, changedProperty: 'value' };
	}
```

#### RecordObject

The `get()` method returns a `RecordObject` — a frozen plain object with all record properties, plus:

- `getUpdatedTime(): number` — Last updated time (milliseconds since epoch)
- `getExpiresAt(): number` — Expiration time, if set

---

### `search(query: RequestTarget | Query, context?): ExtendedIterable`

Performs a query on the resource or table. This is called by `get()` on collection requests and can be overridden to define custom query behavior. The default implementation on tables queries by the `conditions`, `limit`, `offset`, `select`, and `sort` properties parsed from the URL or query object. See [Query Object](#query-object) below for available query options. See the [ExtendedIterable](#extendediterable) below for how to interact with the query results.

---

### `put(target: RequestTarget | Id, data: Promise<object>, context?: Resource | Context): Promise<void> | Response`

### `put(record: object, context?): Promise<void>`

Writes the full record to the table, creating or replacing the existing record. This does _not_ merge the `data` into the existing record — it replaces it. The second form reads the primary key from the record object.

```javascript
await Product.put(34, { name: 'New Product Name' });
// or with the primary key in the object:
await Product.put({ id: 34, name: 'New Product Name' });
```

This is called for HTTP PUT requests, and can be overridden to implement a custom `PUT` handler:

```javascript
class MyResource extends Resource {
	static async put(target, data) {
		const record = await data;
		return super.put(target, { ...record, status: record.status ?? 'active' });
	}
}
```

---

### `patch(target: RequestTarget | Id, data: Promise<object>, context?: Resource | Context): Promise<void> | Response`

Writes a partial record to the table, merging `data` into the existing record.

```javascript
await Product.patch(34, { description: 'Updated description' });
```

This is called for HTTP PATCH requests, and can be overridden to implement a custom `PATCH` handler:

```javascript
class MyResource extends Resource {
	static async patch(target, data) {
		const record = await data;
		return super.patch(target, { ...record, status: record.status ?? 'active' });
	}
}
```

<VersionBadge version="v4.3.0" /> (CRDT support for individual property updates via PATCH)

---

### `post(target: RequestTarget, data: Promise<object>, context?: Resource | Context): Promise<void> | Response`

Called for HTTP POST requests. The default behavior creates a new record, but it can be overridden to implement custom actions. Prefer more explicit methods like `create()` or `update()` over calling `post` directly.

`data` is a promise that resolves to the deserialized request body — the body is read and decoded lazily, so you must `await` `data` before reading its fields. Once awaited, an `application/json` body resolves to the parsed JSON value (typically an object):

```javascript
class MyResource extends Resource {
	static async post(target, data) {
		data = await data;
		if (data.action === 'create') {
			return this.create(target, data.content);
		} else if (data.action === 'update') {
			let resource = await this.update(target);
			resource.set('status', data.status);
			resource.save();
		}
	}
}
```

The shape of the resolved value depends on the request's `Content-Type`. The built-in deserializers produce:

| `Content-Type`                               | resolved `data`       |
| -------------------------------------------- | --------------------- |
| `application/json`                           | parsed JSON value     |
| `application/cbor`, `application/x-msgpack`  | decoded value         |
| `application/x-ndjson`, `application/ndjson` | array of parsed lines |
| `text/plain`                                 | string                |

Custom content types registered through `contentTypes.set(...)` receive whatever value the deserializer returns.

---

### `delete(target: RequestTarget | Id, context?): Promise<void>`

Deletes a record from the table.

```javascript
await Product.delete(34);
```

This is called for HTTP DELETE requests, and can be overridden to implement a custom `DELETE` handler:

```javascript
class MyResource extends Resource {
	static async delete(target) {
		return super.delete(target);
	}
}
```

---

### `create(record: object, context?): Promise<Resource>`

Creates a new record with an auto-generated primary key. Returns the created Resource instance. Do not include a primary key in the `record` argument.

<VersionBadge version="v4.2.0" />

---

### `update(target: RequestTarget | Id, updates?: object): Promise<Resource>`

Returns a mutable Resource instance for a given record. Property changes on the instance are written to the table when the transaction commits. This is the primary method for getting a Resource instance and accessing all instance methods.

```javascript
const product = await Product.update(32);
product.status = 'active';
product.subtractFrom('quantity', 1);
product.save();
```

#### What a tracked record writes

<VersionBadge type="changed" version="v5.4.0" />

Only the properties you assign or change are written. Reading a property, including a sub-object or an array element, is not a write: nothing is saved for it, nothing is added to the audit history, and on a [write-through caching](#write-through-caching) table nothing is sent to the source's `patch`. A sub-object or array you change is written as its whole new value.

A `Date`, `Bytes` (`Buffer` / `Uint8Array`), or other value that is not a plain object or array (such as a `Map`) must be reassigned to be saved. Reading a `Date` or `Bytes` property returns a copy, so changing it in place, such as `product.when.setTime(...)` or `product.bytes[0] = 9`, is not saved. (A value you assigned in the same update is returned as you assigned it.) Build a new value and assign it:

```javascript
product.when = new Date(product.when.getTime() + 60_000);
const bytes = Buffer.from(product.bytes);
bytes[0] = 9;
product.bytes = bytes;
```

`Date` and `Bytes` elements of an array property are the exception: changing one in place, such as `product.dates[0].setTime(...)`, saves the array.

On a table that is not [`@sealed`](../database/schema.md#sealed), assigning a property the schema does not declare (`product.extra = 'x'`) saves it, even when nothing else changed.

<VersionBadge type="changed" version="v5.4.7" />

A sub-object, including one inside an array, works like the plain object it stands for: spread, `Object.keys()`, `Object.entries()`, `Object.assign()`, `Object.hasOwn()`, `in` and `delete` all act on its stored properties. Listing or copying them saves nothing; only an assignment or a `delete` does.

```javascript
product.details = { ...product.details, note: 'checked' }; // keeps the other properties
delete product.details.draft; // removes the property from the stored record
```

As in any JavaScript, a spread is shallow: a sub-object it carries along is still the original record's, so changing it changes that record too.

It differs from a plain object in four ways:

- `structuredClone(product.details)` throws a `DataCloneError`. Clone the sub-object of a record read with `Product.get()` instead.
- `Object.freeze(product.details)`, `Object.seal()` and `Object.preventExtensions()` throw a `TypeError`, and so does `Object.defineProperty()` unless it defines a writable, enumerable and configurable value.
- A stored property hides a sub-object method of the same name, such as `set` or `getProperty`.
- Logging it, with `logger` or `console.log()`, does not show its properties. Log `JSON.stringify(product.details)` instead.

The record itself is a Resource instance, not a sub-object, so `{ ...product }` does not copy its stored properties.

---

### `publish(target: RequestTarget | Id, message: object, context?: Resource | Context): Promise<void>`

Publishes a message to a record/topic using the same primary key structure as records.

```javascript
await Product.publish(34, { event: 'product-purchased', purchasePrice: 100 });
```

This is called for MQTT publish commands. The default behavior records the message and notifies subscribers without changing the record's stored data. This can be overridden to implement custom message handling.

---

### `subscribe(subscriptionRequest?: SubscriptionRequest, context?): Promise<Subscription>`

Called for MQTT subscribe commands. Returns a `Subscription` — an `AsyncIterable` of messages/changes.

When the client unsubscribes, subscribes to the same topic again, or disconnects, Harper releases the subscription: it calls its `end()` if it has one, otherwise `return()` on the iterator it reads (or on the subscription itself), otherwise `close()` (the default stream's). Release is best effort and isolated: a stream whose own methods throw or misbehave may stay open, but cannot stop Harper from releasing the session's other subscriptions or ending the session. Return a new stream for each call, since releasing it ends it for every reader. An async generator cannot be stopped while it waits for its next value; it runs its `finally` only once that wait settles, and Harper does not send what it yields then. To release a source at once, return a table subscription, or the default stream from `super.subscribe()` and detach your source when that stream emits `close`.

#### `SubscriptionRequest` options

All properties are optional:

| Property             | Description                                                                                                                                                                                     |
| -------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `includeDescendants` | Include all updates with an id prefixed by the subscribed id (e.g. `sub/*`)                                                                                                                     |
| `startTime`          | Resume after a local audit-log cursor; all events at that cursor are excluded. Cannot be used with `previousCount`.                                                                             |
| `databaseGeneration` | Resume from `startTime` as a checked position. See [Resuming from a position](#resuming-from-a-position).                                                                                       |
| `previousCount`      | Return up to the last N accepted updates/messages, capped at 1,000. Cannot be used with `startTime`.                                                                                            |
| `includeSuperseded`  | Include record mutations superseded by a later version. Defaults to `false`, or `true` when `rawEvents` is enabled. An explicit value overrides that default. <VersionBadge version="v5.3.0" /> |
| `rawEvents`          | Return raw audit events rather than reconstructing full records. Defaults to `false`.                                                                                                           |
| `omitCurrent`        | Do not send the current/retained record as the first update.                                                                                                                                    |
| `rowFilter`          | Synchronous JavaScript predicate applied to row payloads; sharded non-owner invalidations contain only indexed projections.                                                                     |
| `eventFilter`        | Synchronous JavaScript predicate for events that may not carry an authoritative row.                                                                                                            |

On a sharded non-owner, `rowFilter` sees indexed fields from the invalidation payload even when a full replica is cached locally. Use indexed fields in these predicates: missing unindexed fields can suppress matching updates or satisfy a negated predicate. Do not use such a predicate to decide whether a subscriber may learn a record's id or indexed fields. See [subscription filters](../replication/residency.md#subscription-filters).

#### Superseded record updates

<VersionBadge type="changed" version="v5.3.0" />

By default, table subscriptions skip record mutations whose version differs from the current stored record's version. This applies both to catch-up with `startTime` or `previousCount` and to live delivery. If a record was updated at versions 2, 3, and 4 before catch-up begins, and version 4 is still current, the subscription delivers only version 4. Deletion events require a retained tombstone with a matching version; older updates or deletions superseded by a later write are skipped. If the record or its tombstone has been removed, record mutations are skipped because no current version remains to compare. Published messages are independent events and are not suppressed by this version check. The comparison uses the stored primary entry's metadata version, which publishing also advances. A publication can therefore cause a preceding record mutation to be skipped; this is the existing live-delivery rule, not a separate timestamp tracking only record mutations.

`startTime` is a local audit-log cursor, not a record version. Audit events expose this cursor as `localTime`, which multiple events in a transaction can share. Resuming with `startTime` excludes all events at that cursor, so callers must account for shared cursors before checkpointing.

<VersionBadge type="changed" version="v5.4.0" />

On RocksDB, a table subscription with `startTime` switches from catch-up to live delivery at live delivery's position in each transaction log, not at a `localTime`. A transaction that commits during catch-up with a `localTime` below one already delivered is still delivered, once, and catch-up and live delivery never both deliver the same event. If a transaction log cannot be read up to that position for about five seconds, the subscription ends with a 503 `ServerError` as its last event. Subscribe again from the same `startTime` to retry: resuming from a later `localTime` can skip a transaction that committed during the wait with a lower one.

`previousCount` counts accepted events: superseded or filtered events do not consume the requested count. The request is capped at 1,000 events, and scanning stops after 10,000 in-scope audit entries or the end of retained history, so fewer events may be returned.

Before v5.3.0, non-raw catch-up could include superseded mutations even though non-raw live delivery suppressed them. Consumers that need historical transitions can opt in:

```javascript
const subscription = await Product.subscribe({
	startTime: lastLocalTime,
	includeSuperseded: true,
});

for await (const event of subscription) {
	await processEvent(event);
}
```

With `includeSuperseded: true`, record values are reconstructed for each historical version, unless `rawEvents` is enabled. This option applies to live delivery too. Delivery still depends on retained audit history and subscription filters; it does not provide an exactly-once guarantee.

`rawEvents: true` preserves its existing default of including superseded events. Set `includeSuperseded: false` explicitly to apply the same version and missing-record checks while retaining raw event payloads.

#### Resuming from a position

<VersionBadge version="v5.4.0" />

As of v5.4.0, a subscription on a RocksDB database can resume from a position that Harper checks against the database's history, instead of replaying whatever history is left.

- Every subscription reports `databaseGeneration`, the generation of the database it reads (undefined on LMDB). A database gets a new generation when it is restored, branched or migrated from a copy.
- To resume, pass back the generation with the `localTime` of an event you processed: `subscribe({ databaseGeneration, startTime })`. `startTime` must be a finite number, and `0` is a position (the start of the log) rather than "no start time". `previousCount` cannot be combined with it.
- A position is exclusive, and the events of one transaction share a `localTime`, so a position is safe to record only once every event with that `localTime` has been processed.

Harper refuses a position it cannot replay completely:

| Error                            | Status | Code                          | When                                                                                                     |
| -------------------------------- | ------ | ----------------------------- | -------------------------------------------------------------------------------------------------------- |
| `DatabaseGenerationChangedError` | 409    | `DATABASE_GENERATION_CHANGED` | The database was replaced by a restored or copied state after the position was recorded, or it is LMDB.  |
| `ResumeHistoryUnavailableError`  | 410    | `RESUME_HISTORY_UNAVAILABLE`  | Audit retention pruned history after the position, or one record has more than 10,000 versions after it. |

A subscription to one record is checked against that record's own history: it resumes as long as the record's retained version history still reaches back to the position, even when retention has pruned other history past it. A record first written after the position is checked against retention like a table subscription.

A refusal found before the replay starts rejects `subscribe()`. A prune that lands while the replay runs ends the subscription instead, with the error as its last event. Either way, resynchronize by subscribing without a position.

The returned subscription's `resumeVerified` promise resolves `true` once the replay after the position is complete and checked, and `false` if it was refused or ended first. It never rejects. Do not record a new position from replayed events until it resolves `true`.

The check covers retention and database replacement, not ordering. A transaction's `localTime` is assigned when the transaction starts, so a transaction that commits after you recorded a position can carry a `localTime` below it, and a resume from that position does not replay it.

---

### `connect(target: RequestTarget, incomingMessages?: AsyncIterable): AsyncIterable`

Called for WebSocket and Server-Sent Events connections. `incomingMessages` is provided for WebSocket connections (not SSE). Returns an `AsyncIterable` of messages to send to the client.

---

### `invalidate(target: RequestTarget | Id, context?)`

Marks the specified record as invalid in a caching table, so it will be reloaded from the source on next access.

---

### `sourcedFrom(Resource, options?)`

Configure a table to use another resource as its data source. When a record is not found locally or has expired, it is fetched from the source and cached. Writes to the table are optionally delegated to the source if the source implements `put`, `patch`, or `delete`.

```javascript
tables.MyCache.sourcedFrom(MyDataSource);
```

Options (all optional; prefer setting these via `@table` schema directives):

| Option         | Description                                      |
| -------------- | ------------------------------------------------ |
| `expiration`   | Seconds until a record goes stale                |
| `eviction`     | Seconds after expiration before physical removal |
| `scanInterval` | Seconds between eviction scans                   |

Harper automatically serializes concurrent requests for the same missing or stale record — all waiting requests share a single upstream fetch, preventing cache stampedes.

<VersionBadge type="changed" version="v5.4.1" /> A fetch holds the record for at most 10 seconds. If it is still running then, the next waiting request starts a fresh fetch while the first one finishes; a late result is cached only if nothing newer was cached meanwhile. At most one fetch at a time holds the record, and only that fetch releases it.

<VersionBadge type="changed" version="v5.4.1" /> If the source throws an `Error` whose `statusCode` (or `status`) is 404 or 410 (as an HTTP client that throws on any non-2xx response does), the requests waiting on that fetch in the same worker thread receive that same error object instead of calling the source again, so anything one of them adds to it, such as a nested source's record context in its message, shows on all of them. This does not apply to a thrown `Response` or other non-`Error` value, when the source sets `noCacheStore` on its context, on a read-only node, or while the table is being dropped. After any other failure, the waiting requests fetch again in turn. A failure is never cached, so the next request after them calls the source again.

A record the source returns is cached and returned without the schema checks a `put` of the same record gets, such as for required attributes and attribute types. The source is the record's source of truth, so where it disagrees with the schema, the schema is what needs fixing. A source that returns a query-only `@fullText` field still fails with `502`.

#### Observing cache disposition

Each `get` on a caching table records whether the record came from the cache or from the source in the `loadedFromSource` property of the **`RequestTarget`** for that get. Cache disposition is a per-get result, so it lives on the per-get target — pass an explicit `RequestTarget` to observe it:

```javascript
import { RequestTarget } from 'harper';

const target = new RequestTarget();
target.id = recordId;
const record = await MyCache.get(target);
console.log(target.loadedFromSource); // true = went to the source, false = served from cache
```

The flag settles as follows:

- `true` — the get went to the source: either it fetched the record, or the source errored and a stale cached record was served as a fallback (`staleIfError`). `true` means a source request was made, not necessarily that the returned data is fresh.
- `false` — the record was served from the cache: fresh hits, `onlyIfCached` requests, stale-while-revalidate responses (the source fetch continues in the background), and requests that waited on another request's in-flight fetch of the same record. This last case means a cache hit can still take as long as an upstream fetch.

Note that `get()` returns a plain `RecordObject`, not a resource instance — the record itself does not carry cache disposition; the explicitly passed `RequestTarget` is the supported way to observe it. There is deliberately no request-`Context` mirror of this flag: a context is shared across every `get` in the request (including a caching table's internal gets), so a context-level value would be silently overwritten before the caller could read it.

#### Source `get` — controlling timestamp and expiration

Inside a source `get()` method, the context (`this.getContext()`) exposes caching-specific properties:

```javascript
class MySource extends Resource {
	async get() {
		const context = this.getContext();

		// Pass If-Modified-Since to origin using the existing cached version
		const headers = new Headers();
		if (context.replacingVersion) {
			headers.set('If-Modified-Since', new Date(context.replacingVersion).toUTCString());
		}

		const response = await fetch(`https://api.example.com/${this.getId()}`, { headers });

		// Propagate the origin's Last-Modified timestamp to Harper's ETag
		context.lastModified = response.headers.get('Last-Modified');

		// Honor origin's Cache-Control max-age for per-record TTL
		const maxAge = response.headers.get('Cache-Control')?.match(/max-age=(\d+)/)?.[1];
		if (maxAge) {
			context.expiresAt = Date.now() + Number(maxAge) * 1000;
		}

		// Return origin's 304 as a cache revalidation (no re-download)
		if (response.status === 304) return context.replacingRecord;

		return response.json();
	}
}
```

Context properties available inside a source `get()`:

| Property           | Description                                                                                   |
| ------------------ | --------------------------------------------------------------------------------------------- |
| `replacingVersion` | Timestamp of the currently cached record being replaced (useful for `If-Modified-Since`)      |
| `replacingRecord`  | The currently cached record value (return this on a 304 to skip a re-download)                |
| `lastModified`     | Set this to propagate the origin's timestamp as Harper's `ETag` / `Last-Modified`             |
| `expiresAt`        | Set this (milliseconds epoch) to give the record a per-entry TTL overriding the table default |

#### Source `subscribe` — active caching

For data sources that can push change notifications, implement a `subscribe` method returning an async iterable of events. Harper calls `subscribe` once per process and propagates updates to the cache automatically — no polling needed.

```javascript
class MySource extends Resource {
	async *subscribe() {
		// Option A: async generator
		const stream = connectToExternalEventStream();
		for await (const event of stream) {
			yield {
				type: 'put', // 'put' | 'invalidate' | 'delete' | 'message' | 'transaction'
				id: event.id,
				value: event.data,
				timestamp: event.ts,
			};
		}
	}
}
```

Alternatively, use the default subscription stream to push events from a callback-based source:

```javascript
class MySource extends Resource {
	subscribe() {
		const subscription = super.subscribe();
		remoteClient.on('update', (event) => {
			subscription.send({ type: 'put', id: event.id, value: event.data });
		});
		return subscription;
	}
}
```

**Supported event types:**

| Type          | Description                                                                        |
| ------------- | ---------------------------------------------------------------------------------- |
| `put`         | Record updated — `value` contains the new record                                   |
| `invalidate`  | Record changed but value not provided — cache evicts and re-fetches on next access |
| `delete`      | Record deleted                                                                     |
| `message`     | Pub/sub message passing through the record; record data is not changed             |
| `transaction` | Atomic group of writes; include an array of events in the `writes` property        |

**Event properties:**

| Property    | Description                                                       |
| ----------- | ----------------------------------------------------------------- |
| `type`      | Event type (see above)                                            |
| `id`        | Primary key of the affected record                                |
| `value`     | New record value (for `put` and `message`)                        |
| `writes`    | Array of events for `transaction` events                          |
| `table`     | Target table name (for cross-table writes inside a `transaction`) |
| `timestamp` | Timestamp of the change                                           |

An event can also carry `expiresAt`: when its record expires (milliseconds epoch), or `-1` for never. Without it, the record's `@expiresAt` field or the table's `expiration` applies. On an `@expiresAt` table, a `-1` record whose field holds a timestamp takes that timestamp at the next cleanup scan. Each write in a `transaction` uses only its own `expiresAt`, never the `transaction` event's or another write's.

By default, `subscribe` runs on a single thread to avoid duplicate notifications and race conditions. To run on multiple threads:

```javascript
class MySource extends Resource {
	static subscribeOnThisThread(threadIndex) {
		return threadIndex < 2; // run on first two threads only
	}
	async *subscribe() { ... }
}
```

#### Write-through caching

If the source implements `put`, `patch`, or `delete`, writes to the caching table are forwarded to the source before being committed locally:

```javascript
class MySource extends Resource {
	async get() { ... }

	async put(data) {
		await fetch(`https://api.example.com/${this.getId()}`, {
			method: 'PUT',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify(await data),
		});
	}

	async delete() {
		await fetch(`https://api.example.com/${this.getId()}`, { method: 'DELETE' });
	}
}
```

Harper waits for the source to confirm the write before committing to the local cache (two-phase write).

An incremental write (an HTTP `PATCH`, `Table.patch()`, a saved `update()`, or a SQL `UPDATE`) goes to the source's `patch` when the source defines one. When it defines `put` and no `patch`, Harper merges the change into the whole record and calls `put` with the result. A source that extends `Resource` and defines neither, or `put` without `get`, refuses the write with `405`. Harper looks for them among the methods and statics of the class given to `sourcedFrom`, not on another class its `getResource` returns. A `patch` can also be a class field: to find one, Harper constructs the class once with the id `null` and an empty context. If the constructor throws, the write goes to `patch`, which answers `405` when the class has none. Any other source with `put` and no `get` receives the table's own record with the change merged in.

<VersionBadge type="changed" version="v5.4.7" />

For a source with `put` and no `patch`, the record the change is merged into is the one the cache holds, if a read would return it without asking the source. Otherwise Harper first reads the record with the source's `get`, and waits for it even where [`allowStaleWhileRevalidate`](#allowstalewhilerevalidateentry-id-boolean) would serve the cached record to a read:

- If `get` returns nothing or a `Response` with status `404` or `410`, or throws an error with either status, the write creates the record from the change alone.
- If `get` fails in any other way, returns a `Response` with a status other than `200`, `203`, `404` or `410`, or takes more than 10 seconds to supply the whole record, the write fails and `put` is not called. A `get` that never finishes, or a `Response` whose body never does, leaves the write waiting, so give its request a timeout. A request with `Cache-Control: only-if-cached` fails with `504`, and one with `Cache-Control: no-cache` reads the source even when the cache holds the record.
- If `get` returns a `Response`, the change is merged into its parsed body. If the body is not an object Harper parses, the write fails and `put` is not called; a JSON body needs the `Content-Type` `application/json` with no parameters. The write also fails if `get` returns something without fields, such as a list, a `Buffer` or a `Map`; of such answers, reads cache only lists and bytes, also when the source's `patch` is a class field. (When its `put` is a class field, they cache the others too, and a `PUT` by a user with attribute permissions can be merged into one: define `put` as a method.) A cached `Response` or `Buffer`, or a cached record of the same shape (`headers` with `data` or a Blob `body`; `type: 'Buffer'` with a list in `data`), is not merged into: the write reads the source.
- Writes a transaction makes to one record reach the source in the order they were made. A later one is merged into what the source holds after the earlier one, which costs one more `get` and leaves the cache entry invalidated; with `Cache-Control: only-if-cached` it fails with `504` after the earlier write has reached the source.
- What `get` returned is not stored in the cache, and the record passed to `put` has the fields the cache stores.
- After that read of the source, a read of the record waits until `put` has finished, for up to 10 seconds, so it does not cache what the source held before the write. A `put` that reads the record it is writing through the caching table waits those 10 seconds too; read it from the source instead.

When an incremental write goes to the source and the cache does not hold a record a read would return (it was never read, was invalidated, or has expired), the cache entry is left invalidated, so the next read loads the record from the source. With a source that defines `patch`, a read that was already loading the record can still store the version from before the write. The entry is also left invalidated by a write made with `Cache-Control: no-cache`, and by a patch applied from the source or replicated from another node onto such an entry. For a record that was never read or has expired, and for a `no-cache` write, the write is recorded as an invalidation: subscribers receive an `invalidate` event instead of a `patch` event. A write to a record that was already invalidated is still a `patch` event. A record that has a residency (a sharded table, or a record whose `getResidency` names the nodes that hold it), and every record of a table that sets `setResidencyById`, is not left invalidated by these rules: its cache entry is merged as before. As after `invalidate()`, the invalidated entry holds only the primary key and indexed attributes, and a read for which [`allowStaleWhileRevalidate`](#allowstalewhilerevalidateentry-id-boolean) returns `true` is served that entry while the record loads; return `false` for an entry without the attributes the read needs.

Before v5.4.7, the merge used whatever the cache held, so a `PATCH` of a record that was not cached, was invalidated, or had expired put a partial or out-of-date record to the source, removing fields and Blobs the change did not name. A source with `patch` left the change alone, or merged into the expired record, as a live cache entry. A source that extends `Resource` and defines `put` and no `patch` refused an incremental write with `405`.

On one Harper node, incremental writes to one record through `put` are applied one at a time, whichever thread handles them: each is merged into a record that holds every earlier one this node sent to the source. Harper takes the record's lock before it chooses the record to merge into and keeps it until `put` has finished. It merges into the cached record only when no other write to the record is in progress and none has reached the source without being in the cache yet. Otherwise it reads the record from the source, as for a record that is not cached: one more `get`, and the cache entry is left invalidated. With `Cache-Control: only-if-cached` such a write fails with `504`. Harper tracks writes that are not in the cache yet for groups of keys, so now and then a write to a different record has the same effect.

When a write's `put` succeeded and the write is then not committed (another write of its transaction failed, or the transaction was aborted), the cache entry is left invalidated, since the source holds the change. The same applies when the write commits but the cache keeps a copy with a later version, such as one read from the source just before the `put`, or keeps a later write's value for a field this write changed. A write that commits this way completes only after its node has tried to invalidate that copy. Once it is invalidated, a later read on that node asks the source, except where `allowStaleWhileRevalidate` serves the invalidated entry, with the indexed attributes it had, as described above. If the invalidation fails, Harper logs a warning, the write still succeeds, and reads can return that copy as they would any other cached record. They also can, without a warning, when the copy came from a node whose clock is ahead. Subscribers receive an `invalidate` event for the invalidated record. This covers incremental writes made through `put`, not a full `PUT`. A record with a residency, as above, keeps its cache entry instead, and later incremental writes read it from the source. A write whose `put` failed leaves the cache entry as it was.

This ordering does not cover:

- a `PUT` or `DELETE` of the record made while an incremental write to it is in progress;
- writes made through another Harper node, or by another client of the source: reading from the source and writing back to it are two separate calls, so a write made to the source between them is overwritten;
- a copy replicated from another Harper node that read the source before the `put`: it can replace the cache entry after the write, and the next write is merged into it;
- a record with a residency, as above, that the cache did not hold: the first write leaves an entry with only its own change, and the next one is merged into that entry, so `put` receives a record without the other fields;
- a `put` that takes longer than 10 seconds, after which the next write to the record proceeds;
- a `put` that failed after the source had applied it (a lost response, for example): the cache entry is kept, and the next write is merged into it;
- a process that stops between a successful `put` and its commit: the cache entry lacks the change until the record is next loaded from the source;
- a source whose `get` can return a record older than the last `put` it accepted.

A source that needs any of these to be atomic should define `patch`.

<VersionBadge type="changed" version="v5.4.0" />

On RocksDB, a source method that writes the record being written must do so after its first `await`, by when the cached write has been applied; that write then follows it. One made before that is refused with `409`, since the cached write would overwrite it. When the cached write goes through a `lock()` holder, the source method can not save that record through the holder (`409`, the lock stays usable), and before its first `await` it can not change the holder either. Outside `transaction()` an `update()` through the holder is refused too; inside `transaction()` one left unsaved is committed after the cached write. Await (or catch) every write a source method makes: a refused one is otherwise an unhandled rejection, and the cached write still commits.

**Loading from source in write methods:** Methods other than `get()` do not automatically load data from the source. Call `ensureLoaded()` first if you need the existing record:

```javascript
class MyCache extends tables.MyCache {
	async post(data) {
		await this.ensureLoaded(); // loads from source if not cached
		this.quantity = this.quantity - (await data).purchases;
	}
}
```

#### Passive-active updates

A source `get()` can proactively populate _other_ tables as a side effect, atomically with the main record. Pass `this` (the current context) to any write call to include it in the same transaction:

```javascript
const { Post, Comment } = tables;
class BlogSource extends Resource {
	async get() {
		const post = await (await fetch(`https://my-blog/${this.getId()}`)).json();
		for (const comment of post.comments) {
			await Comment.put(comment, this); // atomic with the Post write
		}
		return post;
	}
}
Post.sourcedFrom(BlogSource);
```

#### Read consistency across databases

A resolver's reads are snapshot-consistent as long as every table it reads lives in the same [database](../database/overview.md#databases) — Harper pins a single transaction snapshot per database, so multiple `get()` calls into tables in that database always see the same point-in-time view, no matter how the resolver interleaves them.

That snapshot is scoped per database. If a resolver reads from one database, `await`s something (an upstream fetch, another async call), and then reads from a second database, the second read is not guaranteed to reflect the same point in time as the first — it can observe writes that landed on the second database during the `await`.

> **Note:** If a `sourcedFrom` resolver must assemble a self-consistent view from multiple tables, keep all of those tables in a single database. If it must span multiple databases, do not assume the combined result is atomic — design for skew between the sources instead.

---

### `getUpdatedTime(): number`

Returns the last updated time of the resource (milliseconds since epoch).

---

### `getRecordCount({ exactCount?: boolean }): Promise<{ recordCount: number, estimatedRange?: [number, number] }>`

Returns the number of records in the table. By default returns an approximate (fast) count. Pass `{ exactCount: true }` for a precise count.

<VersionBadge version="v4.5.0" />

---

### `primaryKey`

The name of the primary key attribute for the table.

### `static path?: string`

<VersionBadge version="v5.1.13" />

Declares the URL path the resource is registered at, overriding the default export-name convention. A leading `/` makes the path root-relative (top-level); a leading `./` or a bare name resolves relative to the component directory. The path may contain `:name` (single-segment) and `*name` (trailing catch-all) parameters, whose matched values are bound onto the request target (e.g. `static path = '/widget/:id'` populates `target.id`).

```js
export class Widget extends Resource {
	static path = '/widget/:id/action/:action';
	static get(target) {
		// GET /widget/10/action/jump -> target.id === '10', target.action === 'jump'
	}
}
```

See [Exporting Resources as Endpoints → Path Parameters](./overview.md#path-parameters) for matching and precedence rules.

---

## Class-level metadata for MCP and OpenAPI

Resource classes — both `@table @export` Resources and programmatic Resource subclasses — can declare class-level static fields that drive the MCP tool descriptors and OpenAPI document. These statics are JSON-Schema-aligned and tool-agnostic; the same data feeds every introspectable surface.

For `@table @export` Resources, `static description` and `static properties` are auto-derived from the GraphQL schema (docstrings and field types). For programmatic Resources, you declare them directly.

### `static description?: string`

Class-level docstring. Consumed by:

- **MCP** — prefixed onto every verb-tool description (`get_X`, `search_X`, etc.) and onto the `harper://schema/{db}/{table}` resource description
- **OpenAPI** — set as the schema-level `description` on the resource's component schema; also prepended to the `description` of every path operation (POST/GET/PUT/PATCH/DELETE)

```typescript
import { Resource } from 'harperdb';

export class ProductInventory extends Resource {
	static description =
		'Aggregate inventory analytics computed over the Product catalog. ' +
		'Read-only; the underlying Product table is the system of record.';

	static async get(target) {
		/* ... */
	}
}
```

### `static properties?: Record<string, JsonSchemaFragment>`

JSON-Schema-shaped attribute map keyed by name. This is the canonical public API for class-level metadata. For `@table @export` Resources it's auto-derived from the GraphQL schema. For programmatic Resources, declare it directly:

```typescript
export class ProductInventory extends Resource {
	static description = '...';
	static properties = {
		sku: { type: 'string', primaryKey: true, description: 'Stock keeping unit; matches Product.sku.' },
		onHand: { type: 'integer', description: 'Current warehouse count.' },
		reserved: { type: 'integer', description: 'Units allocated to open orders but not yet shipped.' },
		stockStatus: {
			type: 'string',
			enum: ['in_stock', 'out_of_stock', 'backorder'],
			description: 'Derived from onHand vs reserved.',
		},
	};

	static async get(target) {
		/* ... */
	}
}
```

For complex types and nested structures, JSON Schema vocabulary applies (`type`, `enum`, `required`, `additionalProperties`, etc.). Per-property `description` flows into both MCP `inputSchema.properties[*].description` and OpenAPI `components.schemas[*].properties[*].description`.

A programmatic Resource marks a property deprecated with `deprecated: true`, optionally with `deprecationReason` (a string) and `sunset` (an ISO 8601 date, `YYYY-MM-DD`), the same declaration a schema's [`@deprecated`](../database/schema.md#deprecated) directive makes <VersionBadge version="v5.5.0" />. MCP and OpenAPI mark the property `deprecated: true` and append the reason and sunset to its description. A `deprecationReason` or `sunset` without `deprecated: true` makes the declaration invalid, and a property flagged `primaryKey: true` is never marked.

**Inheritance composes naturally.** Extend a `@table @export` Resource and override individual entries with spread:

```typescript
const { Product } = tables;

class CustomProduct extends Product {
	static properties = {
		...Product.properties,
		priceCents: {
			...Product.properties.priceCents,
			description: 'Retail price in cents, including any per-customer adjustments.',
		},
	};
}
```

The author writes against `properties` (the public API). Internal code that needs ordered iteration / index metadata continues to read `Class.attributes` (the internal Array form, also inherited).

### `static outputSchemas?: { [verb: string]: JsonSchemaFragment }`

Per-verb output schema overrides for programmatic Resources whose verb methods return a projection rather than the full record. Only `get_*` derives a record-shaped output schema; the write verbs advertise fixed envelopes that do not vary with the record shape:

| Verb                  | Output schema when no override is supplied                                        |
| --------------------- | --------------------------------------------------------------------------------- |
| `get_*`               | The record shape, derived from the Resource's attributes                          |
| `create_*`            | `{ id }` — the new record's primary key, typed by the primary-key attribute       |
| `update_*`, `patch_*` | `{ ok }` — a boolean acknowledgement (`Table.put` / `Table.patch` return nothing) |
| `delete_*`            | `{ deleted }` — a boolean; it does not carry the primary key                      |
| `search_*`            | None. `search_*` deliberately registers no `outputSchema`                         |

So `static outputSchemas` is the only way to describe what a write verb actually returns. `outputSchemas.search` is not read at all — a `search` entry has no effect on `tools/list`.

A programmatic Resource that declares no attributes gets an empty record schema on `get_*`, because the derivation reads the internal `attributes` Array rather than `static properties` ([harper#1923](https://github.com/HarperFast/harper/issues/1923)). Until that is resolved, describe such a Resource's `get_*` result with `static outputSchemas.get`.

```typescript
export class ProductInventory extends Resource {
	static description = '...';
	static properties = {/* full record shape */};

	static outputSchemas = {
		get: {
			type: 'object',
			properties: {
				sku: { type: 'string' },
				onHand: { type: 'integer' },
				stockStatus: { type: 'string', enum: ['in_stock', 'out_of_stock', 'backorder'] },
			},
			required: ['sku', 'onHand', 'stockStatus'],
		},
	};

	static async get(target) {
		/* returns the projection above */
	}
}
```

### `static hidden?: boolean`

When `true`, the Resource is dropped from MCP tool registration and OpenAPI path generation entirely. Data remains accessible via direct Harper interfaces subject to RBAC. Equivalent to applying `@hidden` to the `@table @export` declaration.

```typescript
export class InternalDiagnostics extends Resource {
	static hidden = true;
	static async get(target) {
		/* ... */
	}
}
```

### `static mcp?: { annotations?: { [verb: string]: Annotations } }`

Narrow, MCP-only override for annotation hints that don't fit JSON Schema (such as `idempotentHint` per verb). Documented as discouraged — most authors should only need `static description` + `static properties`. Use this when you need to claim, for example, that your custom `update` semantics are observably idempotent on repeat calls.

```typescript
export class ProductInventory extends Resource {
	static description = '...';
	static properties = {/* ... */};

	static mcp = {
		annotations: {
			update: { idempotentHint: true },
		},
	};
}
```

> **Under-annotate before mis-annotate.** Under MCP semantics, `idempotentHint: true` is a strong claim: the second call must produce the same observable outcome as the first. `add_*`-style operations that return "already exists" on the second call are NOT idempotent in this sense, even though they don't crash. Verify repeat-call behavior end-to-end before annotating.

### `static mcpTools?: McpToolDefinition[]`

Component-author opt-in for exposing non-verb instance methods as MCP tools. Each entry maps an instance-method name to an MCP tool descriptor. RBAC is enforced by the Resource method itself; the MCP layer does not invent new ACLs.

```typescript
export class ProductInventory extends Resource {
	static mcpTools = [
		{
			name: 'reconcile_inventory',
			method: 'reconcileInventory',
			description:
				'Triggers an immediate reconciliation against the warehouse system. ' +
				'Returns the diff applied. Heavy — do not call in a loop.',
			inputSchema: {
				type: 'object',
				properties: {
					sku: { type: 'string', description: 'SKU to reconcile, or omit for full sweep.' },
				},
			},
			annotations: { destructiveHint: false, idempotentHint: false },
		},
	];

	async reconcileInventory(args) {
		/* ... */
	}
}
```

Custom `mcpTools` declarations without a `description` or `inputSchema` are still registered, but Harper emits a warn-once log at registration time — LLM tool selection degrades without these fields.

---

### `setComputedAttribute(name: string, computeFunction: (record) => any)`

Define the compute function for a `@computed` schema attribute.

<VersionBadge version="v4.4.0" />

```javascript
MyTable.setComputedAttribute('fullName', (record) => `${record.firstName} ${record.lastName}`);
```

---

### `getContext(): Context`

Returns the current context, which includes:

- `user` — User object with username, role, and authorization information
- `transaction` — The current transaction

`getContext()` is a Resource instance method. A static verb is not an instance, so it reads the context from the trailing argument the request path passes it — `(target, context)` for `get`/`delete`, `(target, data, context)` for `put`/`patch`/`post`. A direct server-side call supplies that argument only if the caller passes one, so use the [`getContext()` export](#getcontext-context-1) from the `harper` module when a static method must work on both paths.

When triggered by HTTP, the context is the `Request` object with these additional properties:

- `url` — Full local path including query string
- `method` — HTTP method
- `headers` — Request headers (access with `context.headers.get(name)`)
- `responseHeaders` — Response headers (set with `context.responseHeaders.set(name, value)`)
- `pathname` — Path without query string
- `host` — Host from the `Host` header
- `ip` — Client IP address
- `body` — Raw Node.js `Readable` stream (if a request body exists)
- `data` — Promise resolving to the deserialized request body
- `lastModified` — Controls the `ETag`/`Last-Modified` response header
- `requestContext` — (For source resources only) Context of the upstream resource making the data request

---

### `operation(operationObject: object, authorize?: boolean): Promise<any>`

Executes a Harper operations API call using this table as the target. Set `authorize` to `true` to enforce current-user authorization.

---

### `getCurrentUser(): User | undefined`

Returns the user associated with the current request, or `undefined` if no user is authenticated. The returned object exposes the username, role, and `role.permission` flags. This is a Resource **instance** method; a static verb reads the same user from the context it is passed, as `context.user`:

```javascript
static async get(_target, context) {
	const user = context?.user;
	if (!user) return new Response(null, { status: 401 });
	return { username: user.username, role: user.role };
}
```

---

### Session and Login from a Resource

The request context exposes `login` and `session` for handling sign-in/out flows in a custom Resource. A static verb receives it as its trailing argument — `(target, data, context)` for `post`. Sessions require `authentication.enableSessions: true` in `harperdb-config.yaml`.

```typescript
export class SignIn extends Resource {
	static async post(_target, data, context) {
		const { username, password } = (await data) ?? {};
		try {
			await context.login(username, password);
		} catch {
			return new Response('Invalid credentials', { status: 403 });
		}
		return new Response('Logged in', { status: 200 });
	}
}

export class SignOut extends Resource {
	static async post(_target, _data, context) {
		if (!context?.session?.user) return new Response(null, { status: 401 });
		await context.session.update({ user: null });
		return new Response('Logged out', { status: 200 });
	}
}
```

`context.login(username, password)` verifies credentials and establishes the session cookie on success. To end a session, clear its user with `context.session.update({ user: null })` — [`update`](../http/api.md#properties) is the session's only mutator. `context.session` is an empty object rather than `undefined` when sessions are enabled and the request carries no session cookie, so test `context?.session?.user` to detect an established session.

Cookie-based sessions are intended for browser clients. For non-browser clients (CLI tools, mobile apps, service-to-service), use JWT issuance — see [JWT Authentication](../security/jwt-authentication.md).

---

## Resource Instance Methods

A Resource instance is used to update and interact with a single record/resource. It provides functionality for updating properties, accessing property values, and managing record lifecycle. The Resource instance is normally retrieved from the static `update()` method. An instance from a table has updatable properties that can be used to access and update individual properties, as well as methods for more advanced updates and saving data. For example:

```javascript
const product = await Product.update(32);
product.status = 'active';
product.subtractFrom('quantity', 1); // We can use CRDT incrementation/decrementation to safely update the quantity
product.save();
```

Properties declared in the schema can be assigned directly. On a table that is not `@sealed`, an undeclared property can be assigned too, and is saved. See [What a tracked record writes](#what-a-tracked-record-writes).

### `save()`

This saves the current state of the resource to the database in the current transaction. This method can be called after making changes to the resource to ensure that those changes have been saved to the current transaction and can be queried within the same transaction. Any pending changes are automatically saved when the transaction commits (if `save()` has not already saved them).

Inside an explicit LMDB transaction, `save()` does not force a commit; it still waits for pending preparation and reports preparation errors.

<VersionBadge type="changed" version="v5.4.0" />

On RocksDB, a deferred instance save refused with 409 because another write through its lock holder is committing stays pending; call `save()` again after that commit finishes.

On either engine, if the first update fails preparation, `save()` repeats that error until an explicit `update()` succeeds. On RocksDB, this includes held drafts edited with setters after a model-hook failure.

### `addTo(property: string, value: number | bigint)` {#addtoproperty-string-value-number}

Adds `value` to `property` using CRDT incrementation — safe for concurrent updates across threads and nodes.

<VersionBadge type="changed" version="v5.4.0" />

Repeated additions on one instance fold into one operand before it is applied. Declared numeric fields normalize the operands to their declared type. Otherwise, two Number operands sum as Number, two BigInt operands sum exactly as BigInt, and mixed integer operands sum as BigInt. A mixed pair containing a fractional Number sums as Number. If an integer Number sum overflows, it folds as BigInt instead. On a declared Number field, `addTo()` rejects that sum when it cannot convert the BigInt exactly.

Folding can change rounding compared with applying each addition separately. On an untyped field whose current value is missing, null, NaN or a non-numeric string, the sum establishes the field's value and type; this can differ from the first delta's type. Extreme magnitudes can also differ: an overflowing sum may lose cancellation against an opposite-sign Number base, and a fractional Number combined with a BigInt above Number range is rejected as a merged operand even when separate additions to a Number base would yield Infinity.

<VersionBadge version="v4.3.0" />

```javascript
static async post(target, data) {
	const record = await this.update(target.id);
	record.addTo('quantity', -1); // decrement safely across nodes
}
// GET /MyTable/test?foo=bar → primary key is 'test?foo=bar'
```

As of v5.4.0, calls on the same property in one transaction combine:

- Two deltas add up. `record.addTo('n', 5); record.addTo('n', 3)` adds 8 as one commutative addition, which still merges with other writers' additions.
- A delta after an assignment adds to the assigned value. `record.n = 100; record.addTo('n', 7)` stores 107. The write is still an assignment, so it replaces a concurrent writer's change instead of merging with it.
- An assignment after `addTo` replaces the pending delta.

As of v5.4.0, on a property declared `Int`, `Long`, `Float` or `Number`, a BigInt `value` is converted to a number. One beyond 2^53 in magnitude is rejected with a 400 error, and on an `Int` property the 32-bit range check still applies.

### `subtractFrom(property: string, value: number | bigint)` {#subtractfromproperty-string-value-number}

Subtracts `value` from `property` using CRDT incrementation. It combines with other calls in the transaction the same way as [`addTo`](#addtoproperty-string-value-number).

As of v5.4.0, `value` can be a BigInt, like `addTo`: `record.subtractFrom('total', 35n)`. The conversion rule for number-typed properties in [`addTo`](#addtoproperty-string-value-number) applies.

### `set(property: string, value: any): void`

Sets a property to `value`. Equivalent to direct property assignment (`record.property = value`), but useful when the property name is dynamic. On a table that is not `@sealed`, the property does not need to be declared in the schema.

```javascript
const record = await Table.update(target.id);
record.set('status', 'active');
record.save();
```

### `put(record: object): void`

This replaces the current record data in the instance with the provided `record` object.

### `patch(record: object): void`

This merges the provided `record` object into the current record data for the instance.

### `validate(record: object, partial?: boolean): void`

This validates the provided `record` object against the schema, throwing an error if validation fails. If `partial` is true, only validates the provided properties, otherwise validates all required properties. This can be overridden to implement custom validation logic. This is called at the beginning of a transaction commit, prior to writing data to the transaction and fully committing it.

### `publish(message: object): void`

This publishes a message to the current instance's primary key.

### `invalidate(): void`

This invalidates the current instance's record in a caching table, forcing it to be reloaded from the source on next access.

### `getId(): Id`

Returns the primary key of the current instance.

### `getProperty(property: string): any`

Returns the current value of `property` from the record. Useful when the property name is dynamic or when you want an explicit read rather than direct property access.

```javascript
const record = await Table.update(target.id);
const current = record.getProperty('status');
```

### `getUpdatedTime(): number`

Returns the last updated time as milliseconds since epoch.

### `getExpiresAt(): number`

Returns the expiration time, if one is set.

### `allowStaleWhileRevalidate(entry, id): boolean`

For caching tables: return `true` to serve the stale entry while revalidation happens concurrently; `false` to wait for the fresh value.

The hook is synchronous: return a boolean, not a promise. <VersionBadge type="changed" version="v5.4.2" /> A returned promise does not allow serving the stale record, and Harper logs a warning the first time a table's hook returns one; before v5.4.2 any returned promise allowed it.

<VersionBadge type="changed" version="v5.4.2" /> Define the hook on the caching table's class or on the source passed to [`sourcedFrom`](#sourcedfromresource-options). A hook on the table's class takes precedence over one on the source. On the source, it can be a method of a plain source object, a static method of a source class, or an instance method of a source class; a static method is used before an instance method. An instance method is called on a new instance of the source for that id, which has no record loaded, so read the stale record from `entry.value`; a static method or a plain source object avoids creating that instance on each stale read. An instance method on a source class must be defined before the table's first stale read, because Harper looks it up once per source class. A hook on the source is not asked for a read that must revalidate (a `Cache-Control: no-cache` or `must-revalidate` request, or the `noCache` or `mustRevalidate` context option), which waits for the source. A hook on the table's class can still be asked for such a read and serve the stale record. Before v5.4.2 a hook on the source was ignored, and a query on a subclass of the table ignored that subclass's hook and refreshed its rows from the base table's source.

A stale entry can only be served until the table's cleanup scan removes it. Without an `eviction` time (see the [`@table` directive](../database/schema.md#table)), the next scan after the entry expires removes it, and later reads wait for the source; set `eviction` to how long stale entries should remain available. Harper logs a warning the first time a table without an `eviction` time serves a stale entry.

<VersionBadge type="changed" version="v5.4.1" /> A read that serves the stale entry starts a revalidation only if no other request is holding that record's fetch; otherwise it just returns the stale entry. If the revalidation fails, the next read starts another one. This hook is now called before the revalidation starts.

Entry properties:

- `version` — Timestamp/version from the source
- `localTime` — When the resource was last refreshed locally
- `expiresAt` — When the entry became stale
- `value` — The stale record value

The following instances are also implemented on Resource instances for [backwards compatibility with 4.x](../../reference_versioned_docs/version-v4/resources/resource-api.md), but generally not necessary to directly use:

- `get`
- `search`
- `post`
- `create`
- `subscribe`

The arguments these instance methods receive depend on [`static loadAsInstance`](#static-loadasinstance-boolean). Overriding the equivalent static method avoids that dependency entirely and is preferred for new code.

## Concurrency and Safe Concurrent Writes

When multiple writers may touch the same record concurrently, only atomic deltas are safe. Harper resolves deltas at commit time, so the committed result is exact regardless of how the writers interleave:

```javascript
record.addTo('counter', 1); // increment
record.subtractFrom('stock', 1); // decrement
```

Read-then-write patterns — "compare-and-set" — are not safe under concurrency. This includes version-guarded updates (`ifVersion`), create-only "first write wins", reading a value to decide and then writing it back, and HTTP `If-Match` / conditional writes checked without a record lock. All of these read a value _before_ commit and are not re-validated _at_ commit, so two concurrent writers can both pass the check. A REST conditional write checked under the record's lock excludes other conditional writes to that record, within the limits [Conditional Writes](../rest/headers.md#conditional-writes) lists, but not plain writes. Modeling state as commutative deltas avoids the problem entirely.

A few limitations to design around:

- `addTo` and `subtractFrom` return no value, and a read-back immediately after a write is not guaranteed to reflect your own committed result. You cannot use them to read "your position" for an exactly-once claim or a hard limit.
- `subtractFrom` has no floor; concurrent decrements can drive a value negative.
- Assigning a property and calling `addTo` on it in the same transaction makes the write an assignment, which does not merge with concurrent writers. See [`addTo`](#addtoproperty-string-value-number).

For non-commutative operations — claim-once, hard caps, inventory floors, state-machine transitions — serialize the operation through a single owning process, or use an external lock or coordinator. This matters more in a cluster: a counter replicates and converges eventually, but a decision made on one node's not-yet-converged view can be wrong during the replication window. A rate limiter built this way, for example, can transiently over-admit when requests are spread across nodes.

## Returning Errors and Status Codes

A custom resource method controls the HTTP status in a few ways. The key
distinction is **throw vs. return**: throwing rolls the transaction back,
while returning (resolving) commits it.

To return an **error** status, throw — either an `Error` carrying a status, or
a plain object. Both `statusCode` and `status` are honored:

```javascript
async get() {
	const err = new Error('Not found');
	err.statusCode = 404;
	throw err;
}
```

```javascript
async get() {
	throw { status: 400, message: 'Invalid input' };
}
```

To set the status on a **successful** response, return a `Response`, or set it
on the context and return your data — either commits the transaction:

```javascript
async post(target, data) {
	return new Response(body, { status: 201 });
}
```

```javascript
async get() {
	this.getContext().response.status = 202;
	return data;
}
```

A thrown `Response` is honored too — it short-circuits with its own status,
headers, and body — but, being a throw, it **rolls back the transaction**. Use
it for error or redirect short-circuits; `return` a `Response` when a preceding
write in the same method should commit:

```javascript
async post(target, data) {
	// short-circuits to 422; any write earlier in this method is rolled back
	throw new Response(body, { status: 422 });
}
```

One pattern looks like it should work but does not:

- `return { status: 400, data: {...} }` — a bare `status` on a returned plain
  object is ignored (the response is 200) unless the object also carries a
  `headers` field. `status` collides with ordinary record attributes, so
  `headers` is the disambiguator. Return a `Response`, or set
  `context.response.status`, instead.

Note that an unhandled throw currently surfaces its message in the response
body, so avoid putting sensitive detail in thrown error messages.

## Query Object

The `Query` object is accepted by `search()` and the static `get()` method.

### `conditions`

Array of condition objects to filter records. Each condition:

| Property                   | Description                                                                                                                                                                                                                        |
| -------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `attribute`                | Property name, or an array for chained/joined properties (e.g. `['brand', 'name']`). With `conditions`, a relationship name or path; see [relationship groups](#conditions-on-a-to-many-relationship)                              |
| `value`                    | The value to match                                                                                                                                                                                                                 |
| `comparator`               | `equals` (default), `greater_than`, `greater_than_equal`, `less_than`, `less_than_equal`, `starts_with`, `contains`, `ends_with`, `between`, `not_equal`, or a [full-text comparator](../full-text-search/querying.md#match-modes) |
| `conditions`               | Nested conditions array; with `attribute`, conditions on the related table that one related record must meet (no `comparator` or `value`)                                                                                          |
| `operator`                 | `and` (default) or `or` for the nested `conditions`                                                                                                                                                                                |
| `fields`                   | Full-text source fields to search; every name must belong to the selected full-text index                                                                                                                                          |
| `boost`                    | Optional full-text score multiplier (`number`, default `1`); see v5.4 [query-time relevance controls](../full-text-search/querying.md#query-time-relevance-controls)                                                               |
| `should`                   | Optional nonempty array of additional scoring clauses; omitted by default; see v5.4 [query-time relevance controls](../full-text-search/querying.md#query-time-relevance-controls)                                                 |
| `fuzzyDistance`            | Integer edit distance for a fuzzy condition, including negated forms; see [v5.4 fuzzy controls](../full-text-search/querying.md#fuzzy-controls-in-v54) and the server cap.                                                         |
| `fuzzyTranspositions`      | Boolean controlling whether adjacent transpositions count as one edit on a fuzzy condition; see [v5.4 fuzzy controls](../full-text-search/querying.md#fuzzy-controls-in-v54).                                                      |
| `includeHighlights`        | Include configured full-text highlights                                                                                                                                                                                            |
| `maxIndexLagMilliseconds`  | Maximum accepted full-text index lag; see [freshness controls](../full-text-search/querying.md#freshness-controls)                                                                                                                 |
| `waitForIndexMilliseconds` | Time to wait for acceptable full-text coverage; see [freshness controls](../full-text-search/querying.md#freshness-controls)                                                                                                       |

The `fields`, `includeHighlights`, `maxIndexLagMilliseconds` and `waitForIndexMilliseconds` properties apply to full-text conditions (v5.3.0). The `fuzzyDistance` and `fuzzyTranspositions` properties apply to fuzzy conditions in v5.4. The `boost` and `should` controls are available in v5.4; their constraints are described in [query-time relevance controls](../full-text-search/querying.md#query-time-relevance-controls). See [Querying Full-Text Indexes](../full-text-search/querying.md) for their constraints, error behavior, and permission requirements for direct server-side searches.

Full-text conditions use `matches`, `matches_all`, `matches_phrase`, `matches_prefix`, `matches_fuzzy`, or `matches_fuzzy_prefix` against a declared full-text index. Each comparator also has a `not_` form: `not_matches`, `not_matches_all`, `not_matches_phrase`, `not_matches_prefix`, `not_matches_fuzzy`, and `not_matches_fuzzy_prefix`. A negated condition requires a positive full-text condition on the same index. See [Full-text query execution](./query-optimization.md#full-text-search-work-and-paging) for paging costs and work limits.

Example with nested conditions:

```javascript
Product.search({
	conditions: [
		{ attribute: 'price', comparator: 'less_than', value: 100 },
		{
			operator: 'or',
			conditions: [
				{ attribute: 'rating', comparator: 'greater_than', value: 4 },
				{ attribute: 'featured', value: true },
			],
		},
	],
});
```

**Chained attribute references** (for relationships/joins): Use an array to traverse relationship properties:

```javascript
Product.search({ conditions: [{ attribute: ['brand', 'name'], value: 'Harper' }] });
```

<VersionBadge version="v4.3.0" />

#### Null and omitted values

<VersionBadge type="changed" version="v5.4.0" />

:::note Pending release

Targeted for v5.4.0; not released yet. See [Match null and omitted values the same way whether a condition leads the scan or filters](https://github.com/HarperFast/harper/pull/3925).

:::

Conditions treat a stored `null` and an omitted attribute the same way, except `equals` with a `null` value, which matches a stored `null` only. `not_equal` with a non-null value matches null and omitted values, and `not_equal` with `null` matches values that are present and not `null`. No range comparator matches a null or omitted value, and a `null` lower bound means no lower bound. On an array attribute, `not_equal` matches a record when at least one element differs. These rules hold whether or not the attribute is indexed, and whichever condition runs first. See [Null and Omitted Values](../rest/querying.md#null-and-omitted-values) for the full rules and the sample data used here:

```javascript
// ids 2, 3, 4, 5 and 6: the null and omitted discounts match
Product.search({ conditions: [{ attribute: 'discount', comparator: 'not_equal', value: 5 }] });
// ids 1 and 2: the same records as less_than_equal 10
Product.search({ conditions: [{ attribute: 'discount', comparator: 'between', value: [null, 10] }] });
```

#### Conditions on a to-many relationship

<VersionBadge type="changed" version="v5.4.0" />

Each condition whose path traverses a to-many relationship is met by some related record, which can differ from the one that meets another condition. To require one related record to meet several conditions, use a relationship group (Added in: v5.4.0): a condition whose `attribute` names the relationship (or a path ending in one), with a `conditions` array on the related table and no `comparator` or `value`. Its `operator` defaults to `and`; with `or`, one related record must meet at least one of the conditions.

```javascript
const brands = [];
for await (const brand of Brand.search({
	conditions: [
		{
			attribute: 'products',
			conditions: [
				{ attribute: 'name', value: 'Keyboard' },
				{ attribute: 'price', comparator: 'greater_than_equal', value: 30 },
			],
		},
	],
	select: ['id', 'name', { name: 'products', select: ['name', 'price'] }],
})) {
	brands.push(brand);
}
```

On the [sample brand and product data](../rest/querying.md#filtering-and-paging-each-relationship), `brands` contains Acme with only its Keyboard. With `'Cable'` in place of `'Keyboard'`, `brands` is empty: no product is a Cable that costs at least 30. As two separate conditions, `{ attribute: ['products', 'name'], value: 'Cable' }` and `{ attribute: ['products', 'price'], comparator: 'greater_than_equal', value: 30 }` match Acme, and selecting `products` returns all three of its products, since each meets one of the conditions.

A group's conditions can be groups themselves, including another relationship group; the [REST bracket form](../rest/querying.md#conditions-one-related-record-must-meet) describes nesting and paths. With [`checkPermission: true`](#checkpermission), a group needs read permission on the related table and on each related attribute its conditions name, as a path does; otherwise the search throws an error with `statusCode` 403. On a to-one relationship, a group matches the same records as separate conditions. A group without conditions, with a `comparator` or `value`, on an attribute that is not a relationship, or with a full-text comparator in its conditions throws an error with `statusCode` 400. The operations API's `search_by_conditions` does not support relationship groups.

### `operator`

Top-level `and` (default) or `or` for the `conditions` array.

### `limit`

Maximum number of records to return.

### `offset`

Number of records to skip (for pagination).

### `select`

Properties to include in each returned record. Can be:

- Array of property names: `['name', 'price']`
- Nested select for related records: `[{ name: 'brand', select: ['id', 'name'] }]`
- String to return a single property per record: `'id'`

Special properties:

- `$id` — Returns the primary key regardless of its name
- `$updatedtime` — Returns the last-updated timestamp
- `$distance` — When the query ranks or filters by a vector index, returns the computed distance from the target vector. See [Vector Indexing](../database/schema.md#vector-indexing).

<VersionBadge version="v5.3.0" />

Full-text queries add two special properties:

- `$score`: When a query uses a full-text index, returns its BM25 relevance score. In v5.4, supplied [query-time boosts and optional clauses](../full-text-search/querying.md#query-time-relevance-controls) contribute to this score.
- `$highlights`: Enables and returns full-text fragments and matching spans when the index has highlighting configured. See [Highlights](../full-text-search/querying.md#highlights).

#### Selecting related records

When a field is defined as a [relationship](../database/schema.md#relationships), `select` can pull the related record(s) into each result as a nested property — the programmatic equivalent of the REST `select(name,author{name})` syntax.

- **Whole related record** — list the relationship field by name. The related record (or an array of records for a to-many relationship) is attached as a nested property:

  ```javascript
  // `author` is a relationship field
  const book = await Book.get({ id: 42, select: ['id', 'title', 'author'] });
  book.author.name; // the full related Author record
  ```

- **Partial related record** — use an object `{ name, select }` to choose which fields of the related record to return. Unselected fields are omitted:

  ```javascript
  const book = await Book.get({ id: 42, select: ['id', 'title', { name: 'author', select: ['name'] }] });
  ```

- **Nesting** — a `select` inside an object entry may itself contain more `{ name, select }` objects, traversing multiple relationships in one query:

  ```javascript
  select: ['id', 'name', { name: 'segments', select: ['id', 'name', { name: 'client', select: ['id', 'name'] }] }];
  ```

A to-many relationship resolves to an array of records; depending on access pattern you may need to `await` the property before iterating it.

**Join behavior:** selecting a relationship without an outer condition on it behaves as a **LEFT JOIN**: parents with no related row remain present, with the relationship omitted or empty. A top-level `conditions` entry on a related attribute (for example, `attribute: ['author', 'name']`) joined with `and` behaves as an **INNER JOIN**: it removes parents without a matching related row and restricts the selected related records. With several such entries on one to-many relationship, the selection keeps the related records that meet at least one of them; a [relationship group](#conditions-on-a-to-many-relationship) keeps the records that meet the whole group. A `conditions` array inside a nested `select` object only filters the displayed children; it does not remove a parent.

**A related-attribute condition inside `or` decides parents only.** <VersionBadge type="changed" version="v5.4.0" /> It does not restrict which related records `select` returns for a matching parent:

```javascript
const brands = [];
for await (const brand of Brand.search({
	conditions: [
		{
			operator: 'or',
			conditions: [
				{ attribute: ['products', 'name'], value: 'Cable' },
				{ attribute: 'id', value: 44 },
			],
		},
	],
	select: ['id', { name: 'products', select: ['name'] }],
})) {
	brands.push(brand);
}
```

`brands` contains Acme with all three of its products and Studio Gear with its Stand and Monitor. Without the `or` group, the Cable condition would restrict Acme's `products` to the Cable. A condition joined with `and` beside the `or` group still restricts the selection. In v5.3.5, this search returned Acme with only its Cable and Studio Gear with an empty `products` array.

#### Constraining related records

:::note Pending release

Targeted for v5.4.0; not released yet. See [Honor nested relationship filters and pagination](https://github.com/HarperFast/harper/pull/3279), [Fix wrong rows, unfiltered selects and ignored sorts in relationship queries](https://github.com/HarperFast/harper/pull/3775), and [Make each relationship condition existential, and add relationship[...] for conditions one related record must meet](https://github.com/HarperFast/harper/pull/3927).

:::

A relationship selection object accepts `conditions`, `operator`, `sort`, `offset`, and `limit`, with an optional `select` projection:

```javascript
const brand = await Brand.get({
	id: 42,
	select: [
		'id',
		{
			name: 'products',
			conditions: [{ attribute: 'price', comparator: 'greater_than_equal', value: 30 }],
			sort: { attribute: 'price' },
			offset: 0,
			limit: 1,
			select: ['id', 'price'],
		},
	],
});
```

The single-record example returns:

```json
{
	"id": 42,
	"products": [
		{
			"id": "p2",
			"price": 35
		}
	]
}
```

**Outer relationship conditions joined with `and` also restrict nested results.** You do not need to repeat an outer product-price condition inside the `products` selection. For example, this returns only brands with products costing at least 30, and includes their cheapest qualifying product:

```javascript
const brands = [];
for await (const brand of Brand.search({
	conditions: [{ attribute: ['products', 'price'], comparator: 'greater_than_equal', value: 30 }],
	select: ['id', 'name', { name: 'products', sort: { attribute: 'price' }, limit: 1, select: ['id', 'name', 'price'] }],
})) {
	brands.push(brand);
}
```

Using the [sample brand and product data](../rest/querying.md#filtering-and-paging-each-relationship), `brands` contains:

```json
[
	{
		"id": 42,
		"name": "Acme",
		"products": [
			{
				"id": "p2",
				"name": "Keyboard",
				"price": 35
			}
		]
	},
	{
		"id": 44,
		"name": "Studio Gear",
		"products": [
			{
				"id": "p5",
				"name": "Stand",
				"price": 45
			}
		]
	}
]
```

Add a nested `conditions` array only to narrow these inherited candidates further; it does not remove qualifying parents. See the [REST scenarios](../rest/querying.md#filtering-and-paging-each-relationship) for nested-only filtering, stricter child filters, and per-parent pagination.

`operator` defaults to `and`; use `or` to combine the nested conditions as alternatives.

For production collections, also set a top-level `limit` to bound parents. Use a unique final sort key for both parent and child order, and remember that a small child limit does not bound sorting work. See [parent pagination and stable sorting](../rest/querying.md#bound-parent-pages-and-use-stable-sorting) for an example and performance guidance.

These options apply independently to each parent's children in both single-record `get()` and collection queries. `limit` is a count; `offset` is the number of eligible children to skip. These nested options do not remove parents: a parent with no matching children remains present with an empty to-many array. Nested conditions qualify immediate children, and one that traverses a further relationship follows the [same rules](#conditions-on-a-to-many-relationship) as a top-level condition; descendant filtering requires a selection on that descendant. Top-level `and` conditions on that relationship still restrict the child candidates available to the nested selection, to the children that meet at least one of them, so a single condition need not be repeated; a condition inside an `or` group does not restrict them.

See [Filtering and Paging Each Relationship](../rest/querying.md#filtering-and-paging-each-relationship) for missing-value behavior, authorization, cache-local eligibility and ordering, scan costs, and unsupported constraints.

### `sort`

Sort order object:

| Property     | Description                                                |
| ------------ | ---------------------------------------------------------- |
| `attribute`  | Property name (or array for chained relationship property) |
| `descending` | Sort descending if `true` (default: `false`)               |
| `next`       | Secondary sort to resolve ties (same structure)            |

<VersionBadge type="changed" version="v5.5.0" /> On a sealed table, each `attribute` in the `next` chain of a search's `sort` must start at an attribute the current schema declares or at record metadata such as `$updatedtime`; an undeclared one is rejected with a 404, as an undefined first `attribute` already is outside an `or` search. A `sort` inside a relationship's `select` is not checked. Before v5.5.0 it was not checked, so rows written before the table was sealed could still sort by such an attribute; declare it to keep doing so. An open table skips this schema check. A `next` with no `attribute`, an empty one, or an empty path is rejected on every table.

For top-level collection queries, Harper uses an index to provide sort order, so a `sort` needs one of:

- An `@indexed` sort `attribute`. Harper aligns the scan with the index automatically — **no condition is required**, and the condition (if any) does not have to be on the sort attribute. A condition on the sort attribute that cannot read its index is the exception; see below.
- At least one `conditions` entry (on **any** attribute) when the sort `attribute` is not indexed. Harper filters by the condition and then orders the result set in memory.

Only the combination of a non-indexed sort `attribute` **and** zero conditions is rejected:

> `HdbError: <attribute> is not indexed and not combined with any other conditions`

Note the bare `@primaryKey` is treated as not indexed for this purpose (it has its own primary store rather than a secondary index), so sorting by the primary key alone — with no conditions — hits this error.

To iterate a whole table in primary-key order, add an open-ended range condition (which can be on the primary key or any other attribute):

```javascript
Product.search({
	conditions: [{ attribute: 'id', comparator: 'greater_than', value: '' }],
	sort: { attribute: 'id' },
});
```

Alternatively, pass `allowFullScan: true` to permit an unconditional ordered scan, or — if order doesn't matter — omit `sort` entirely and `search({})` will iterate without an index requirement.

<VersionBadge type="changed" version="v5.4.0" /> An indexed sort `attribute` does not guarantee an index-ordered scan. When the condition Harper runs first is on the sort attribute but cannot read that attribute's index, as with `not_equal` and a non-null value on an attribute other than the primary key, Harper collects and sorts every matching record in memory before applying `offset` and `limit`. Before v5.4.0, such a query, or one whose condition was on an unindexed sort attribute, could return records in primary-key order. See [Sorting](./query-optimization.md#sorting).

<VersionBadge type="changed" version="v5.4.0" /> When `attribute` is a path array that traverses a to-many relationship, each parent's sort key is the list of its related records' values in relationship order: the related records' primary-key order in the foreign-key index for a `@relationship(to: ...)` field (not sorted by the target attribute or reduced to a min/max), or the stored foreign-key array order for a `@relationship(from: ...)` array. Top-level `conditions` on a relationship restrict which parents match and (when joined with `and`) which children `select` returns, but do not narrow the related records loaded into each parent's sort key. Lists compare element by element (`['alpha']` < `['alpha', 'delta']` < `['bravo']`), and `descending: true` reverses that order. A parent with no related records has an empty list (`[]`), a related record that omits the sort attribute (or an unresolved ID in a `@relationship(from: ...)` array without `filterMissing`) produces `undefined` at that position, and an explicit `null` attribute produces `null`: both `null` and `undefined` sort before booleans, numbers, and strings (`[]` and `[undefined]` compare as equal because reading past the end of a shorter array yields `undefined`). Across multiple to-many hops, each hop produces a list in relationship order, so two to-many hops compare a nested list of lists per parent (`[]` < `[[], ['a']]` < `[['b']]`). The index-or-condition rule above checks `@indexed` on the target attribute at the end of the path. List-per-parent sorting runs in memory when the target attribute is not `@indexed` (with a condition or `allowFullScan: true`), when a more selective condition on another attribute leads the query, or when `enforceExecutionOrder: true` is set, loading the related records for every matched parent; if the target attribute is `@indexed` and no more selective condition on another attribute leads the query, Harper instead drives the scan from the related table's index join (yielding each parent at its first matching index entry and, when unconditional, omitting parents with no related records). Note that, unlike a nested `select` sort (`select: [{ name: 'products', sort: { attribute: 'price' } }]`), which checks read permissions on the child sort attribute and orders children within each parent, a top-level `sort` orders the parent records and does not currently enforce `attribute_permissions` on the related sort attribute, so restricting read access to a child attribute does not prevent ordering parent records by it:

```javascript
// On the Brand/Product sample in REST Querying, orders qualifying brands by
// each brand's full products.name list in primary-key order:
// Acme (['Cable', 'Keyboard', 'Dock']) before Studio Gear (['Stand', 'Monitor']).
Brand.search({
	conditions: [{ attribute: ['products', 'price'], comparator: 'greater_than_equal', value: 30 }],
	sort: { attribute: ['products', 'name'], next: { attribute: 'id' } },
});
```

### `explain`

If `true`, returns conditions reordered as Harper will execute them (for debugging and optimization).

### `enforceExecutionOrder`

If `true`, forces conditions to execute in the order supplied, disabling Harper's automatic re-ordering optimization.

### `checkPermission`

Trusted server-side calls skip table authorization by default. When delegating a read to `Table.search()` or `Table.get()`, set `checkPermission: true` on the query and pass the authenticated `context` as the second argument. Harper then authorizes the read using `context.user`, including table, selected-property, and full-text source-field permissions. Passing the context alone does not request this check. Record-level restrictions require a synchronous, server-controlled `rowFilter`.

<VersionBadge type="changed" version="v5.4.0" />

Harper authorizes a copy of the query object, leaving the application's object as written. You can reuse one query object, such as a module-level constant, across requests and users: each call checks its own `context.user`, including attribute and related-table permissions. If you observe `loadedFromSource` after a `get`, use a per-get target and read the flag on the object you passed in.

Harper refuses to authorize a query object that an earlier authorization already narrowed with an error (HTTP 500). For example, do not run a query through `allowRead` yourself and then dispatch it with `checkPermission: true`; pass the original, unauthorized query object instead.

Set this flag in server-controlled code whenever the endpoint promises authorized access. Never accept its value or copy a permission object from client data.

---

## RequestTarget

`RequestTarget` represents a URL path mapped to a resource. It is a subclass of `URLSearchParams`.

Properties:

- `pathname` — Path relative to the resource, without query string
- `search` — The query/search string portion of the URL
- `id` — Primary key derived from the path
- `isCollection` — `true` when the request targets a collection
- `rowFilter` — Synchronous JavaScript predicate applied to candidate records during search. It cannot be set by REST or QUERY request data.
- `checkPermission` — Trusted server-side code making a direct Resource call may set this to `true` and pass the authenticated `context` to request authorization using `context.user`. See the [Query Object](#checkpermission) for read-query reuse from v5.4.0 and the HTTP 500 refusal of already narrowed objects. Never accept or copy this field or a permission object from client data.

Standard `URLSearchParams` methods are available:

- `get(name)`, `getAll(name)`, `set(name, value)`, `append(name, value)`, `delete(name)`, `has(name)`
- Iterable: `for (const [name, value] of target) { ... }`

When a URL uses Harper's extended query syntax, these are parsed onto the target:

- `conditions`, `limit`, `offset`, `sort`, `select`

---

## RecordObject

The `get()` method returns a `RecordObject` — a frozen plain object with all record properties, plus:

- `getUpdatedTime(): number` — Last updated time (milliseconds since epoch)
- `getExpiresAt(): number` — Expiration time, if set

---

## ExtendedIterable

The `ExtendedIterable` extends and behaves like an `AsyncIterable`, but also includes a set of array-like methods:

- `map`: Returns a new `ExtendedIterable` with the results of calling a provided function on every element in the calling `ExtendedIterable` (lazily evaluated as the iterable is consumed).
- `filter`: Returns a new `ExtendedIterable` with the elements that pass the test implemented by the provided function (lazily evaluated as the iterable is consumed).
- `flatMap`: Returns a new `ExtendedIterable` with the results of calling a provided function on every element in the calling `ExtendedIterable` and then flattening the result by one-level (lazily evaluated as the iterable is consumed).
- `concat`: Returns a new `ExtendedIterable` that contains the elements of the calling `ExtendedIterable` followed by the elements of the iterable passed as an argument (lazily evaluated as the iterable is consumed).
- `forEach`: Iterates the `ExtendedIterable`, calling the provided function once per element. This is executed eagerly/immediately.
- `slice`: Returns a new `ExtendedIterable` containing a subset of the elements of the calling `ExtendedIterable` (lazily evaluated as the iterable is consumed).
- `mapError`: Returns a new `ExtendedIterable` with that matches the calling `ExtendedIterable`, but maps any element evaluation that throws an error (lazily evaluated as the iterable is consumed) to a new value.

These methods are intended to allow you to easily interact with the results of search queries, without having to convert the `ExtendedIterable` to an array. Generally, converting results to an array is discouraged because it can consume a excessive memory for large results, and undermines Harper's efficient iteration/streaming system. For example, you might write a `get` method like:

```javascript
static async function get(target) {
	const records = this.search(target);
	// we can filter records here
	const filteredRecords = records.map((record) => record.quantity > 100);
	// we can map to new values
	const mappedRecords = filteredRecords.map((record) => ({ ...record, extraProperty: 'value' }));
	// we never converted this to an array, large results can efficiently to be streamed to the client
	return mappedRecords;
}
```

If we do want to iterate the results within a function using a for-loop, you can use the `for await` syntax:

```javascript
for await (const record of records) {
	if (record.name === 'I found what I was looking for') {
		return record;
	}
}
```

(but again, using a for-loop to convert to an array is discouraged)

See the [ExtendedIterable documentation](https://github.com/harperfast/extended-iterable) for more details.

## Response Object

Resource methods can return:

1. **Plain data** — serialized using content negotiation
2. **`Response`-like object** with `status`, `headers`, and `data` or `body`:

```javascript
// Redirect
return { status: 302, headers: { Location: '/new-location' } };

// Custom header with data
return { status: 200, headers: { 'X-Custom-Header': 'value' }, data: { message: 'ok' } };
```

`body` must be a string, `Buffer`, Node.js stream, or `ReadableStream`. `data` is an object that will be serialized.

<VersionBadge version="v4.4.0" />

### Throwing Errors

Uncaught errors are caught by the protocol handler. For REST, they produce error responses. Set `error.statusCode` to control the HTTP status:

```javascript
if (!authorized) {
	const error = new Error('Forbidden');
	error.statusCode = 403;
	throw error;
}
```

---

## Context and Transactions

Harper's HTTP/REST request handler automatically starts a transaction for each request, and assigns the `Request` object as the current context. The current context is available via `getContext()` as export from the `harper` module, or as a global variable. All database interactions that are called from the request will automatically use that transaction, for reading and writing data. Transactions and context are tracking using [asynchronous context tracking](https://nodejs.org/dist/latest/docs/api/async_context.html).

However, you can explicitly create transactions to control the scope of atomicity and isolation. Transactions are created with the `transaction()` method, which establishes a transaction and context that are used for all subsequent database operations within the asynchronous context of the transaction. For example:

```javascript
import { transaction } from 'harper';

function receivedShipment(products) {
	let myContext = {};
	trasaction(myContext, async () => {
		for (let received of products) {
			let product = await Product.update(received.productId);
			product.addTo('quantity', received.quantity);
		}
	}); // all the product updates will be atomically commmited in this transaction
}
```

See [Global APIs — transaction](../components/javascript-environment.md#transaction) for more information on starting transactions outside of request handlers.

---

### `getContext(): Context`

getContext is availabe as export from the `harper` module, or as a global variable, and returns the current context, which includes:

- `user` — User object with username, role, and authorization information
- `transaction` — The current transaction

When triggered by HTTP, the context is the `Request` object with these additional properties:

- `url` — Full local path including query string
- `method` — HTTP method
- `headers` — Request headers (access with `context.headers.get(name)`)
- `responseHeaders` — Response headers (set with `context.responseHeaders.set(name, value)`)
- `pathname` — Path without query string
- `host` — Host from the `Host` header
- `ip` — Client IP address
- `body` — Raw Node.js `Readable` stream (if a request body exists)
- `data` — Promise resolving to the deserialized request body
- `lastModified` — Controls the `ETag`/`Last-Modified` response header
- `requestContext` — (For source resources only) Context of the upstream resource making the data request
