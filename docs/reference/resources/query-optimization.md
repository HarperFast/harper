---
title: Query Optimization
sidebar_position: 30
sidebar_label: 'Query Optimization'
---

<!-- Source: versioned_docs/version-4.7/reference/resources/query-optimization.md (primary) -->
<!-- Source: release-notes/v4-tucker/4.3.0.md (query optimizations introduced) -->

# Query Optimization

<VersionBadge version="v4.3.0" /> (query planning and execution improvements)

Harper has powerful query functionality with excellent performance characteristics. Like any database, different queries can vary significantly in performance. Understanding how querying works helps you write queries that perform well as your dataset grows.

## Query Execution

At a fundamental level, querying involves defining conditions to find matching data and then executing those conditions against the database. Harper supports indexed fields, and these indexes are used to speed up query execution.

When conditions are specified in a query, Harper attempts to utilize indexes to optimize the speed of query execution. When a field is not indexed, Harper checks each potential record to determine if it matches the condition — this is a full table scan and degrades as data grows (`O(n)`).

When a query has multiple conditions, Harper attempts to optimize their execution order. For intersecting conditions (the default `and` operator), Harper applies the most selective and performant condition first. If one condition can use an index and is more selective than another, it is used first to narrow the candidate set before filtering on the remaining conditions.

The `search` method supports an `explain` flag that returns the query execution order Harper determined, useful for debugging and optimization:

```javascript
const result = await MyTable.search({
	conditions: [...],
	explain: true,
});
```

For union queries (`or` operator), each condition is executed separately and the results are merged.

## Conditions, Operators, and Indexing

When a query is executed, conditions are evaluated against the database. Indexed fields significantly improve query performance.

### Index Performance Characteristics

| Operator                                                             | Uses index         | Notes                                                                                                                                           |
| -------------------------------------------------------------------- | ------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| `equals`                                                             | Yes                | Fast lookup in sorted index                                                                                                                     |
| `greater_than`, `greater_than_equal`, `less_than`, `less_than_equal` | Yes                | Range scan in sorted index; narrower range = faster                                                                                             |
| `starts_with`                                                        | Yes                | Prefix search in sorted index                                                                                                                   |
| `not_equal` with a non-null value                                    | No                 | Full scan required (unless combined with selective indexed condition); a `sort` on the same attribute runs in memory, except on the primary key |
| `contains`                                                           | No                 | Full scan required                                                                                                                              |
| `ends_with`                                                          | No                 | Full scan required                                                                                                                              |
| `!= null`                                                            | Yes (special case) | Can use indexes to find non-null records; only helpful for sparse fields                                                                        |

**Rule of thumb**: Use `equals`, range operators, and `starts_with` on indexed fields. Avoid `contains`, `ends_with`, and `not_equal` as the sole or first condition in large datasets.

### Full-text search

<VersionBadge version="v5.3.0" /> <EngineBadge engines="RocksDB" />

A condition using a `FullText` field declared with `@fullText` is executed by the native full-text engine and ranked with BM25, adjusted by any supplied [query-time relevance controls](../full-text-search/querying.md#query-time-relevance-controls) in v5.4. Compatible `and` filters narrow the matches. Harper loads current source records and removes stale or deleted candidates before returning them.

Keep result pages bounded. Before v5.4, prefix and fuzzy-prefix expressions restrict `offset + limit` to 100. In v5.4, bounded queries can traverse beyond that window within request budgets. An unbounded query can still fail when it exceeds a native window or configured limit. See [paging and prefix result windows](../full-text-search/querying.md#paging-and-prefix-result-windows). Use source-field weights to tune index-level ranking. In v5.4, [query-time relevance controls](../full-text-search/querying.md#query-time-relevance-controls) adjust scores per request without an index rebuild. Enable positions, surface terms, and highlighting only when their query features are needed. See [Full-Text Search](../full-text-search/overview.md).

### Indexed vs. Non-Indexed Fields

Indexed fields provide `O(log n)` lookup — fast even as the dataset grows. Non-indexed fields require `O(n)` full table scans.

Trade-off: indexes speed up reads but add overhead to writes (insert/update/delete must update the index). This is usually worth it for frequently queried fields.

### Primary Key vs. Secondary Index

Querying on a **primary key** is faster than querying on a secondary (non-primary) index, because the primary key directly addresses the record without cross-referencing.

Secondary indexes are still valuable for query conditions on other fields, but expect slightly more overhead than primary key lookups.

### Cardinality

More unique values (higher cardinality) = more efficient indexed lookups. For example, an index on a boolean field has very low cardinality (only two possible values) and is less efficient than an index on a `UUID` field. High-cardinality fields benefit most from indexing.

### Querying an Attribute Whose Index Is Still Building

<VersionBadge version="v5.1.5" />

When a secondary index is still being built — for example, just after a new `@indexed` attribute is added, or while an index rebuilds following a schema change or upgrade — a query that relies on that index cannot return correct results yet. Rather than silently returning a partial result set, Harper rejects the query with a retryable `503`:

| Property  | Value                                                                 |
| --------- | --------------------------------------------------------------------- |
| Status    | `503`                                                                 |
| Code      | `INDEX_REBUILDING`                                                    |
| Retryable | `true`                                                                |
| Message   | `"<attribute>" is not indexed yet, can not search for this attribute` |

This is a transient condition — the index finishes building in the background, after which the same query succeeds. Clients should retry (with backoff) rather than treating it as an empty result or a permanent failure. On the operations API the error body includes `code` and `retryable`, so callers can branch on `error.code === 'INDEX_REBUILDING'` or `error.retryable`.

The table stays writable while an index builds. See [Adding an Index to a Table That Has Records](../database/schema.md#adding-an-index-to-a-table-that-has-records) for what a build guarantees, and [Rebuilding an Index](../database/schema.md#rebuilding-an-index) for repairing one.

## Full-Text Search Work and Paging

<VersionBadge type="changed" version="v5.4.0" />

<EngineBadge engines="RocksDB" />

Full-text and autocomplete queries use Harper's existing `limit` and `offset` options. Each page runs a new query: changed records, permissions or index contents can cause records to repeat or be omitted between pages. There is no retained search across requests. See [REST paging and counts](../rest/querying.md#pagination-and-total-count) for URL syntax and count behavior.

Within one request, Harper uses one native reader to fetch ranked batches. It checks source versions and record filters before counting records toward the requested offset and limit. In v5.4, prefix and fuzzy-prefix searches can return more than the native ordinary autocomplete window. Before v5.4, prefix and fuzzy-prefix requests whose `offset + limit` exceeded 100 were rejected with 400; requests within that window could still return short pages after filtering. In v5.4, the native search window is not a total-result cutoff for bounded Harper queries.

For example, with `offset: 20` and `limit: 10`, Harper skips the first 20 eligible records and returns the next 10. Hits rejected by source-version checks or record filters do not count toward those 30 records, but fetching them still consumes the raw-hit budget. Harper fetches additional batches as needed until it fills the page, exhausts the matches or reaches a request limit.

Use a bounded `limit` for large result sets. An unbounded search that exceeds its native window, fetched-hit limit or retained-result limit throws 400; use a bounded query. Exhausting the execution-time budget instead throws 503. `offset + limit` must not exceed either `storage.fullText.maxResultsPerRequest` or `storage.fullText.maxRawHitsPerRequest`; replayed or rejected hits can exhaust the raw-work budget earlier. Raising only the raw-hit budget allows more filtering work without raising the retained-record target. Offset requests revisit earlier matches and can retain up to `offset + limit` accepted records. Raising work limits can increase CPU, reads and memory use.

The fetched-hit budget includes the initial batch replay when Harper switches to native traversal. It counts hits returned by the native library, not every record Tantivy visits while scoring. Exhausting that budget throws a 400 error; exhausting the execution budget throws 503. A budget failure is a failed query, not a completed short page. If a REST response has already started streaming, a later query error cuts off a JSON-array stream and aborts the connection—with a best-effort `{ "error": "ErrorName: message" }` element or with no terminal diagnostic if interrupted mid-record—instead of changing its HTTP status, so JSON-array clients must treat a stream or JSON-parse failure, or a terminal `error` element, as a failed response; see [When a Streamed Response Fails](../rest/content-types.md#when-a-streamed-response-fails). For other formats, detect terminal error records or stream and decoding failures; status 200 and count headers alone do not prove completion. See [REST paging](../rest/querying.md#pagination-and-total-count). When there are no further native matches, Harper returns the eligible records found, which may be an empty result. This differs from reaching a budget while more matches remain.

Configure the request work limits, query admission policy and native process budgets under [`storage.fullText`](../configuration/options.md#storage). See [Set Configuration](../configuration/operations.md#set-configuration) for restart requirements. The execution budget is not a hard response-time guarantee: reader acquisition, query construction and some native operations can take additional time. Freshness waiting and reader acquisition use separate bounds.

### Native runtime configuration

Harper captures native process budgets before loading application components, or on an earlier main-thread native load or managed worker spawn. Application-created workers inherit that configuration. Create workers from a Harper application component after initialization. A worker created before capture fails on its first native full-text load with `FullTextWorkerInitializationError` (500, non-retryable); recreate that worker after Harper initializes.

Replacement workers keep the captured budgets after a configuration change. See [Set Configuration](../configuration/operations.md#set-configuration) before changing these budgets.

### Readiness and recovery

Full-text indexes require audit logging. New schema tables must explicitly declare `@table(audit: true)` when adding `@fullText`, even if global audit logging is enabled; an existing audited table can add an index without restating `audit`. Setting `@table(audit: false)` while an index is declared is rejected during schema registration.

Harper v5.4 uses `@harperfast/fulltext` 0.9.0 with Tantivy 0.27.0. Compatible text-only 0.7.0 and 0.8.0 checkpoints are reused without another rebuild. Existing 0.5.0 and prerelease 0.6 indexes using current field-based declarations need an automatic local rebuild after this engine upgrade. Follow [upgrading existing indexes](../full-text-search/overview.md#upgrading-existing-indexes) for affected versions, draining traffic, readiness checks, matching changes and current-engine recovery. Earlier beta declarations and indexes have no supported migration path. See [write backpressure](../full-text-search/overview.md#write-backpressure) for local write refusal and retry guidance.

| Failure                                                | HTTP status | Code and retry guidance                                                                                                                                                                     |
| ------------------------------------------------------ | ----------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Raw-hit or retained-result budget                      | 400         | No readiness code. Narrow the query or adjust the named budget.                                                                                                                             |
| Execution budget                                       | 503         | No readiness code. Narrow the query; the same expensive query can fail again.                                                                                                               |
| Native busy                                            | 503         | No readiness code. Reduce concurrency or retry with backoff; inspect process-wide native capacity, including `storage.fullText.runtime.maxExpensiveSearches`, before raising limits.        |
| Index unknown, needs-rebuild or rebuilding             | 503         | `INDEX_REBUILDING`, with `retryable: true`, for a not-ready readiness check. Retry with backoff while the index rebuilds.                                                                   |
| Coverage lag, wait timeout or local write backpressure | 503         | `DERIVED_INDEX_LAGGING`, with `retryable: true`. Retry with backoff while the index catches up. Ordinary local writes can be refused after more than 30 seconds of index lag.               |
| Index unavailable                                      | 503         | No readiness-specific code or retryable flag. Inspect readiness and logs; fix the reported problem before retrying.                                                                         |
| Query host becomes non-ready during a coverage wait    | 503         | Can return no readiness-specific code or retryable flag. Inspect readiness before deciding whether to retry.                                                                                |
| Worker loaded native search before runtime capture     | 500         | REST reports `code: "FullTextWorkerInitializationError"`; the Operations API can omit that code, so inspect the error message too. Non-retryable; recreate the worker after initialization. |

A native result that exceeds the response-byte envelope can return 413, including an oversized ordinary batch even when each individual hit would fit. Other native failures and invalid query configuration can return 500; inspect the error and server logs rather than assuming they are retryable. The table lists common failures, not every possible error.

For read-after-write queries, `maxIndexLagMilliseconds: 0` requires coverage of writes already committed on the queried node. It does not wait for replication to deliver writes from another node. `waitForIndexMilliseconds` lets a query wait for coverage (default `0`, maximum `30000` ms); without an override, the allowed index lag is `3000` ms. These options belong to the full-text condition. They wait for coverage, not for an unavailable index to recover. Readiness is checked first; a query host that becomes rebuilding or unavailable during wait setup can fail immediately with a bare 503.

Concurrent requests each have their own work budget. These per-request budgets do not cap the number of concurrent Harper queries or prevent brief event-loop delays during synchronous source reads. Measure deep offsets and selective filters under the expected concurrency before raising budgets.

`INDEX_REBUILDING` and `DERIVED_INDEX_LAGGING` identify retryable readiness or coverage failures. Retry with backoff while the index makes progress. Transaction history retained under [`logging.auditRetention`](../logging/configuration.md#loggingauditretention) (default `3d`) is used for catch-up. Lost history can require a rebuild; retries alone do not repair an index that cannot catch up. Use [`describe_table`](../operations-api/operations.md#describe_table) to inspect `full_text_indexes[].readiness`, including its state and reason. Stop aggressive transaction-log cleanup and correct the reported configuration or storage problem before restarting the same Harper version to retry activation. Keep full-text traffic drained until readiness and required coverage recover; do not edit native files. Budget and native-busy failures do not carry those readiness codes. A native busy response also returns 503; reduce concurrency or retry with backoff. For an execution-budget failure, narrow the query, reduce the offset or adjust the work budget instead of repeatedly submitting the same expensive query.

<<<<<<< HEAD
<<<<<<< HEAD
<<<<<<< HEAD
Native page, response-byte and highlight limits still apply. The fulltext 0.9.0 library defaults to 64 analyzed terms per query leaf and 256 compiled clauses per query. Harper configures these through `storage.fullText.query.maxQueryTerms` (maximum `1024`) and `storage.fullText.query.maxQueryClauses` (maximum `4096`); omitted values retain the 64/256 defaults. Native validation enforces the supported ceilings. Changes to these host query settings require a full Harper process restart; `restart_service` alone does not apply them. Native invalid-query validation returns 400 before response headers; the streaming-error guidance above still applies. Raising request work budgets does not change these separate query-capacity settings or native ceilings. See the [published native limits](https://github.com/HarperFast/fulltext/blob/v0.9.0/docs/limits.md) for page, byte and highlight bounds.
=======
Native page, response-byte and highlight limits still apply. The fulltext library defaults to 64 analyzed terms per query leaf and 256 compiled clauses per query. Harper configures these through `storage.fullText.query.maxQueryTerms` (maximum `1024`) and `storage.fullText.query.maxQueryClauses` (maximum `4096`); omitted values retain the 64/256 defaults. Native validation enforces the supported ceilings. Changes to these host query settings require a full Harper process restart; `restart_service` alone does not apply them. A native invalid-query rejection is a `ClientError` with status 400, but a streamed REST response may already have started, so the 400 can arrive in the body instead of the status line; see [how a capacity rejection reaches the client](../full-text-search/querying.md#how-a-capacity-rejection-reaches-the-client). Raising request work budgets does not change these separate query-capacity settings or native ceilings. See the [published native limits](https://github.com/HarperFast/fulltext/blob/v0.9.1/docs/limits.md) for page, byte and highlight bounds.
>>>>>>> f89b01e14 (Document that a full-text capacity rejection often arrives after the response starts)
=======
Native page, response-byte and highlight limits still apply. The fulltext library defaults to 64 analyzed terms per query leaf and 256 compiled clauses per query. Harper configures these through `storage.fullText.query.maxQueryTerms` (maximum `1024`) and `storage.fullText.query.maxQueryClauses` (maximum `4096`); omitted values retain the 64/256 defaults. Native validation enforces the supported ceilings. Changes to these host query settings require a full Harper process restart; `restart_service` alone does not apply them. A native rejection of an invalid or over-capacity query is a `ClientError` with status 400, but a streamed REST response may already have started, so the 400 can arrive in the body instead of the status line; see [how a capacity rejection reaches the client](../full-text-search/querying.md#how-a-capacity-rejection-reaches-the-client). Raising request work budgets does not change these separate query-capacity settings or native ceilings. See the [published native limits](https://github.com/HarperFast/fulltext/blob/v0.9.1/docs/limits.md) for page, byte and highlight bounds.
>>>>>>> 2838643d5 (Say which native rejections query-optimization.md's streaming note covers)
=======
Native page, response-byte and highlight limits still apply. The fulltext library defaults to 64 analyzed terms per query leaf and 256 compiled clauses per query. Harper configures these through `storage.fullText.query.maxQueryTerms` (maximum `1024`) and `storage.fullText.query.maxQueryClauses` (maximum `4096`); omitted values retain the 64/256 defaults. Native validation enforces the supported ceilings. Changes to these host query settings require a full Harper process restart; `restart_service` alone does not apply them. A native rejection of an invalid or over-capacity query is a `ClientError` with status 400, but a streamed REST response may already have started, so the client can get an error record in the body, a cut-off body or a closed connection instead of a 400 status; see [how a capacity rejection reaches the client](../full-text-search/querying.md#how-a-capacity-rejection-reaches-the-client). Raising request work budgets does not change these separate query-capacity settings or native ceilings. See the [published native limits](https://github.com/HarperFast/fulltext/blob/v0.9.1/docs/limits.md) for page, byte and highlight bounds.
>>>>>>> 162c5e505 (Qualify the capacity-rejection table by HTTP version and compression, scope retries to read-only requests)

## Relationships and Joins

Harper supports relationship-based queries that join data across tables. See [Schema documentation](../database/schema.md) for how to define relationships.

Join queries involve more lookups and naturally carry more overhead. The same indexing principles apply:

- Conditions on joined table fields should use indexed columns for best performance.
- If a relationship uses a foreign key, that foreign key should be indexed in both tables.
- Higher cardinality foreign keys make joins more efficient.

Example of an indexed foreign key that enables efficient join queries:

```graphql
type Product @table {
	id: Long @primaryKey
	brandId: Long @indexed # foreign key — index this
	brand: Related @relationship(from: "brandId")
}
type Brand @table {
	id: Long @primaryKey
	name: String @indexed # indexed — enables efficient brand.name queries
	products: Product @relationship(to: "brandId")
}
```

<VersionBadge version="v4.3.0" />

## Sorting

Sorting can significantly impact query performance.

- **Aligned sort and index**: If the sort attribute is the same indexed field used in the primary condition, and that condition reads the field's index (such as `equals`, a range, or `starts_with`), Harper can use the index to retrieve results already in order — very fast.
- **Unaligned sort**: If the sort is on a different field than the condition, the sort field is not indexed, or the condition on it cannot read its index (such as `not_equal` with a non-null value on an attribute other than the primary key), Harper must retrieve and sort all matching records. For large result sets this can be slow, and it also **defeats streaming** (see below). A `limit` does not reduce this work: Harper sorts every match before returning the page.

<VersionBadge type="changed" version="v5.4.0" /> Before v5.4.0, a sort on the same attribute as an unindexed condition or a `not_equal` condition could return records in primary-key order; Harper now sorts them. This change is pending release; see [Null and Omitted Values](../rest/querying.md#null-and-omitted-values).

Best practice: sort on the same indexed field you are filtering on with an index-reading condition, or sort on a secondary indexed field with a narrow enough condition to produce a manageable result set.

## Streaming

Harper can stream query results — returning records as they are found rather than waiting for the entire query to complete. This improves time-to-first-byte for large queries and reduces peak memory usage.

**Streaming is defeated** when:

- A sort order is specified that is not aligned with the condition's index
- The full result set must be materialized to perform sorting

When streaming is possible, results are returned as an `AsyncIterable`:

```javascript
for await (const record of MyTable.search({ conditions: [...] })) {
	// process each record as it arrives
}
```

Failing to iterate the `AsyncIterable` to completion keeps a read transaction open, degrading performance. Always ensure you either fully iterate or explicitly release the query.

### Draining or Releasing a Query

An open query holds an active read transaction. While that transaction is open, the underlying data pages and internal state for the query cannot be freed — they remain pinned in memory until the transaction closes. In long-running processes or under high concurrency, accumulating unreleased transactions degrades throughput and increases memory pressure.

The transaction closes automatically once the `AsyncIterable` is fully iterated. If you need to stop early, you must explicitly signal that iteration is complete so Harper can release the transaction.

**Breaking out of a `for await...of` loop** is the most natural way. The JavaScript runtime automatically calls `.return()` on the iterator when a `break`, `return`, or `throw` exits the loop:

```javascript
for await (const record of MyTable.search({ conditions: [...] })) {
	if (meetsStopCriteria(record)) {
		break; // iterator.return() is called automatically — transaction is released
	}
	process(record);
}
```

**Calling `.return()` manually** is useful when you hold an iterator reference directly:

```javascript
const iterator = MyTable.search({ conditions: [...] })[Symbol.asyncIterator]();
try {
	const { value } = await iterator.next();
	process(value);
} finally {
	await iterator.return(); // explicitly closes the iterator and releases the transaction
}
```

Avoid storing an iterator and abandoning it (e.g. never using it in a for-loop or calling `.return()`), as the transaction will remain open until the iterator is garbage collected — which is non-deterministic.

## Practical Guidance

### Index fields you query on frequently

```graphql
type Product @table {
	id: Long @primaryKey
	name: String @indexed # queried frequently
	category: String @indexed # queried frequently
	description: String # not indexed (rarely in conditions)
}
```

### Use `explain` to diagnose slow queries

```javascript
const result = await Product.search({
	conditions: [
		{ attribute: 'category', value: 'electronics' },
		{ attribute: 'price', comparator: 'less_than', value: 100 },
	],
	explain: true,
});
// result shows the actual execution order Harper selected
```

### Prefer selective conditions first

When Harper cannot auto-reorder (e.g. with `enforceExecutionOrder`), put the most selective condition first:

```javascript
// Better: indexed, selective condition first
Product.search({
	conditions: [
		{ attribute: 'sku', value: 'ABC-001' }, // exact match on indexed unique field
		{ attribute: 'active', value: true }, // low cardinality filter
	],
});
```

### Use `limit` and `offset` for pagination

```javascript
Product.search({
	conditions: [...],
	sort: { attribute: 'createdAt', descending: true },
	limit: 20,
	offset: page * 20,
});
```

### Avoid wide range queries on non-indexed fields

```javascript
// Slow: non-indexed field with range condition
Product.search({
	conditions: [{ attribute: 'description', comparator: 'contains', value: 'sale' }],
});

// Better: use an indexed field condition to narrow first
Product.search({
	conditions: [
		{ attribute: 'category', value: 'clothing' }, // indexed — narrows to subset
		{ attribute: 'description', comparator: 'contains', value: 'sale' }, // non-indexed, applied to smaller set
	],
});
```
