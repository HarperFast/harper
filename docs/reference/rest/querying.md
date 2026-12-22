---
title: REST Querying
sidebar_position: 20
sidebar_label: 'Querying'
---

<!-- Source: versioned_docs/version-4.7/developers/rest.md (querying sections - primary) -->
<!-- Source: release-notes/v4-tucker/4.1.0.md (iterator-based queries) -->
<!-- Source: release-notes/v4-tucker/4.3.0.md (relationships/joins, sorting, nested select, null indexing) -->
<!-- Source: release-notes/v4-tucker/4.5.0.md (improved URL path parsing, directURLMapping) -->

# REST Querying

Harper's REST interface supports a rich URL-based query language for filtering, sorting, selecting, and limiting records. Queries are expressed as URL query parameters on collection paths.

## Basic Attribute Filtering

Search by attribute name and value using query parameters. The queried attribute must be indexed.

```http
GET /Product/?category=software
```

Multiple attributes can be combined — only one needs to be indexed for the query to execute:

```http
GET /Product/?category=software&inStock=true
```

### Null Queries

<VersionBadge version="v4.3.0" />

Query for records that store `null`, or for records whose value is present and not `null`:

```http
GET /Product/?discount=null
GET /Product/?discount=ne=null
```

`discount=null` matches records that store `null` in `discount`. A record that omits `discount` matches neither query. See [Null and Omitted Values](#null-and-omitted-values) for how other comparators treat null and omitted values.

Note: Only indexes created in v4.3.0 or later support null indexing. Existing indexes must be rebuilt (removed and re-added) to support null queries.

## Comparison Operators (FIQL)

Harper uses [FIQL](https://datatracker.ietf.org/doc/html/draft-nottingham-atompub-fiql-00) syntax for comparison operators:

| Operator                                  | Meaning                                 |
| ----------------------------------------- | --------------------------------------- |
| `==`                                      | Equal                                   |
| `=lt=`                                    | Less than                               |
| `=le=`                                    | Less than or equal                      |
| `=gt=`                                    | Greater than                            |
| `=ge=`                                    | Greater than or equal                   |
| `=ne=`, `!=`                              | Not equal                               |
| `=between=(low,high)`, `=gele=(low,high)` | At least `low` and at most `high`       |
| `=gelt=(low,high)`                        | At least `low` and less than `high`     |
| `=gtle=(low,high)`                        | Greater than `low` and at most `high`   |
| `=gtlt=(low,high)`                        | Greater than `low` and less than `high` |
| `=ct=`                                    | Contains (strings)                      |
| `=sw=`, `==<value>*`                      | Starts with (strings)                   |
| `=ew=`                                    | Ends with (strings)                     |
| `=`, `===`                                | Strict equality (no type conversion)    |
| `!==`                                     | Strict inequality (no type conversion)  |

Full-text indexes support `=matches=`, `=matches_all=`, `=matches_phrase=`, `=matches_prefix=`, `=matches_fuzzy=`, and `=matches_fuzzy_prefix=`. Each has a negated form: `=not_matches=`, `=not_matches_all=`, `=not_matches_phrase=`, `=not_matches_prefix=`, `=not_matches_fuzzy=`, and `=not_matches_fuzzy_prefix=`. Combine a negated condition with a positive full-text condition on the same index; a structured filter alone does not qualify. These use the full-text index rather than ordinary string comparisons. See [Full-text query execution](../resources/query-optimization.md#full-text-search-work-and-paging).

**Examples**:

```http
GET /Product/?price=gt=100
GET /Product/?price=le=20
GET /Product/?name==Keyboard*
GET /Product/?category=software&price=gt=100&price=lt=200
GET /Product/?price=between=(100,200)
```

For date fields, colons must be URL-encoded as `%3A`:

```http
GET /Product/?listDate=gt=2017-03-08T09%3A30%3A00.000Z
```

### Full-Text Operators

<VersionBadge version="v5.3.0" /> <EngineBadge engines="RocksDB" />

For a `FullText` field carrying `@fullText`, use the field name as the query attribute and choose a full-text comparator:

```http
GET /Product/?catalogSearch=matches=waterproof%20trail
GET /Product/?catalogSearch=matches_phrase=trail%20running
GET /Product/?catalogSearch=matches_prefix=waterproof%20tra&limit(10)
```

REST supports `matches`, `matches_all`, `matches_phrase`, `matches_prefix`, `matches_fuzzy`, and `matches_fuzzy_prefix`, plus a `not_` form of each. A negated full-text condition requires a non-negated condition on the same index. Repeat the parameter to provide both conditions:

```http
GET /Product/?catalogSearch=matches=waterproof&catalogSearch=not_matches=leather
```

REST's `limit(start,end)` uses an exclusive end. In v5.4, this prefix query skips 100 eligible products and requests the next 10, within request budgets:

```http
GET /Product/?catalogSearch=matches_prefix=waterproof%20tra&limit(100,110)
```

Use `Table.search()` or `search_by_conditions` when conditions need source-field selection, condition-level highlighting, or freshness controls. For v5.4 [query-time relevance controls](../full-text-search/querying.md#query-time-relevance-controls), use HTTP `QUERY`, `Table.search()` or `search_by_conditions`. See [Querying Full-Text Indexes](../full-text-search/querying.md) for ranking, highlights, query combinations, and freshness controls.

The REST URL syntax searches every source field in the index, so the caller must be allowed to read every source field. Before v5.4, prefix and fuzzy-prefix queries restrict `offset + limit` to 100. In v5.4, bounded full-text and autocomplete queries can pass that native window within request budgets; source-version checks and filters run before records count toward the offset and limit. Each page is a new query and can see concurrent changes. See [paging and prefix result windows](../full-text-search/querying.md#paging-and-prefix-result-windows). Full-text queries cannot provide an exact total count. On a REST interface with `exactCount: true`, a `Prefer: count=exact` request returns an unavailable total (`Content-Range: items <range>/*`). Without that opt-in, Harper applies `count=estimated` instead and can return an estimate.

### Chained Conditions (Range)

Omit the attribute name on the second condition to chain it against the same attribute:

```http
GET /Product/?price=gt=100&lt=200
```

Chaining supports `gt`/`ge` combined with `lt`/`le` for range queries. No other chaining combinations are currently supported.

### Type Conversion

For FIQL comparators (`==`, `!=`, `=gt=`, etc.), Harper applies automatic type conversion:

| Syntax                                    | Behavior                                    |
| ----------------------------------------- | ------------------------------------------- |
| `name==null`                              | Converts to `null`                          |
| `name==123`                               | Converts to number if attribute is untyped  |
| `name==true`                              | Converts to boolean if attribute is untyped |
| `name==number:123`                        | Explicit number conversion                  |
| `name==boolean:true`                      | Explicit boolean conversion                 |
| `name==string:some%20text`                | Keep as string with URL decode              |
| `name==date:2024-01-05T20%3A07%3A27.955Z` | Explicit Date conversion                    |

If the attribute specifies a type in the schema (e.g., `Float`), values are always converted to that type before searching.

For strict operators (`=`, `===`, `!==`), no automatic type conversion is applied — the value is decoded as a URL-encoded string, and the attribute type (if declared in the schema) dictates type conversion.

### Null and Omitted Values

<VersionBadge type="changed" version="v5.4.0" />

:::note Pending release

Targeted for v5.4.0; not released yet. See [Match null and omitted values the same way whether a condition leads the scan or filters](https://github.com/HarperFast/harper/pull/3925).

:::

A record can store `null` in an attribute, or omit the attribute. Comparators treat a null value and an omitted value the same way, except `==null`, which matches a stored `null` only. The rules hold whether or not the attribute is indexed, and whichever condition Harper runs first:

- `ne` (`!=`) with a non-null value matches null and omitted values.
- No range comparator (`lt`, `le`, `gt`, `ge`, `between`, `gele`, `gelt`, `gtle`, `gtlt`) matches a null or omitted value.
- A `null` lower bound means no lower bound: `ge=null` and `gt=null` match every non-null value, and `between=(null,10)` returns the same records as `le=10`. A `null` upper bound, `lt=null` and `le=null` match nothing.
- On an array attribute, `ne=v` matches a record when at least one element is not `v`. An array whose elements all equal `v` (`["sale"]`, `["sale", "sale"]`) does not match, an empty array matches no `ne` condition, and a null or omitted array matches `ne=v` for a non-null `v`.

<VersionBadge type="changed" version="v5.4.6" /> `ne=null` matches an object, and an array that holds one, on an indexed attribute too, and returns a record once however many elements its array holds. An index has no entry for an object, so on an indexed attribute whose type allows one (`Any`, `ID`, `Bytes`, a list of those, or no declared type) Harper checks `ne=null` against each record and does not read the index for it; combine it with another indexed condition on a large table. Before v5.4.6, `ne=null` skipped those records when it was the condition Harper ran first.

Scalar-declared indexed attributes (`String`, `Int`, and so on) still read the index when REST `ne=null` is the condition Harper runs first and assume one indexed value per record: if a scalar-declared column holds non-scalar values (for example after a schema redeclaration or a `sourcedFrom` cache fill), a leading `ne=null` returns a record holding an array once per distinct indexed non-null element and omits records holding objects, `[]`, or `[null]`. When another indexed condition leads, `ne=null` runs as a record filter: it returns each matching array record once and includes objects (except those whose `0` property is `null`), while still omitting `[]` and `[null]`.

For example, with this schema and data:

```graphql
type Product @table @export {
	id: ID @primaryKey
	discount: Int @indexed
	tags: [String] @indexed
}
```

| `id` | `discount` | `tags`             |
| ---- | ---------- | ------------------ |
| 1    | `5`        | `["sale"]`         |
| 2    | `10`       | `["sale", "new"]`  |
| 3    | `null`     | `["sale", "sale"]` |
| 4    | omitted    | `[]`               |
| 5    | `15`       | `null`             |
| 6    | `20`       | omitted            |

| Query                                      | Matching `id`s |
| ------------------------------------------ | -------------- |
| `GET /Product/?discount=ne=5`              | 2, 3, 4, 5, 6  |
| `GET /Product/?discount=ne=null`           | 1, 2, 5, 6     |
| `GET /Product/?discount=null`              | 3              |
| `GET /Product/?discount=lt=12`             | 1, 2           |
| `GET /Product/?discount=ge=null`           | 1, 2, 5, 6     |
| `GET /Product/?discount=between=(null,10)` | 1, 2           |
| `GET /Product/?discount=between=(10,null)` | none           |
| `GET /Product/?tags=ne=sale`               | 2, 5, 6        |
| `GET /Product/?tags=ne=null`               | 1, 2, 3        |

The table lists which records match, not their order. Sorting puts null and omitted values first, or last with `-`, with no guaranteed order between the two. `GET /Product/?discount=ne=5&sort(discount)` returns 3 and 4 in either order, then 2, 5, 6.

Before v5.4.0, results depended on the query plan: an indexed `ne` that led the query dropped null and omitted values, `ge=null` and `between=(null,x)` matched stored `null` values, and `ne` compared an unindexed array as a whole.

SQL follows different rules: `<>` and `NOT IN` exclude null and omitted values, and `IS NULL` matches both. See [NULL and omitted values in SQL](../operations-api/sql.md#null-and-omitted-values).

## Unions (OR Logic)

Use `|` instead of `&` to combine conditions with OR logic:

```http
GET /Product/?rating=5|featured=true
```

## Grouping

Use parentheses or square brackets to control order of operations. Brackets directly after a relationship name mean [something else](#conditions-one-related-record-must-meet):

```http
GET /Product/?rating=5|(price=gt=100&price=lt=200)
```

Square brackets are recommended when constructing queries from user input because standard URI encoding safely encodes `[` and `]` (but not `(`):

```http
GET /Product/?rating=5&[tag=fast|tag=scalable|tag=efficient]
```

Constructing from JavaScript:

```javascript
let url = `/Product/?rating=5&[${tags.map(encodeURIComponent).join('|')}]`;
```

These root-level brackets group conditions. Brackets directly after a relationship name among the conditions, such as `products[name=Cable&price=ge=30]`, instead hold conditions that [one related record must meet](#conditions-one-related-record-must-meet). Brackets after a relationship name inside `select()`, such as `select(id,products[limit(1)])`, form a [nested relationship query](#filtering-and-paging-each-relationship).

Groups can be nested for complex conditions:

```http
GET /Product/?price=lt=100|[rating=5&[tag=fast|tag=scalable|tag=efficient]&inStock=true]
```

## Query Functions

Harper supports special query functions using call syntax, included in the query string separated by `&`.

### `select(properties)`

Specify which properties to include in the response.

| Syntax                                 | Returns                                                                                                                |
| -------------------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| `?select(property)`                    | Values of a single property directly                                                                                   |
| `?select(property1,property2)`         | Objects with only the specified properties                                                                             |
| `?select([property1,property2])`       | Arrays of property values                                                                                              |
| `?select(property1,)`                  | Objects with a single specified property                                                                               |
| `?select(property{subProp1,subProp2})` | Nested objects with specific sub-properties                                                                            |
| `?select(id,products[limit(1)])`       | Parents with a constrained relationship selection; see [relationship options](#filtering-and-paging-each-relationship) |

**Examples**:

```http
GET /Product/?category=software&select(name)
GET /Product/?brand.name=Microsoft&select(name,brand{name})
```

### `limit(end)` or `limit(start,end)`

Return records in the zero-based window from `start` (inclusive) to `end` (exclusive). `limit(end)` starts at zero; `limit(start,end)` returns at most `end - start` records. The same window semantics apply inside relationship selections.

```http
GET /Product/?rating=gt=3&inStock=true&select(rating,name)&limit(20)
GET /Product/?rating=gt=3&limit(10,30)
```

### `sort(property)` or `sort(+property,-property,...)`

Sort results by one or more properties. Prefix `+` or no prefix = ascending; `-` = descending. Multiple properties break ties in order.

```http
GET /Product/?rating=gt=3&sort(+name)
GET /Product/?sort(+rating,-price)
```

<VersionBadge type="changed" version="v5.4.0" /> A sort also applies when a condition on the sort attribute cannot read that attribute's index, as with an unindexed attribute, or `ne` with a non-null value on an attribute other than the primary key (`?discount=ne=5&sort(discount)`). Harper then collects and sorts every matching record in memory before applying `limit()`, so a small page does not reduce the work. Before v5.4.0, such a query could return records in primary-key order. See [Sorting](../resources/query-optimization.md#sorting) for performance guidance.

## Pagination and Total Count

<VersionBadge version="v5.3.0" />

Use `limit(start,end)` to page through a collection, and opt in to a total match count with the `Prefer` request header (`Prefer: count=exact`) so a client can render pagination (for example "1-25 of 1,234") without a second request.

Counting is opt-in: without the header, no count is computed and no count headers are returned. It applies only to `GET`/`HEAD` requests and requires a bounded page — the page size (`end - start`, or `end` in the one-argument form) must be a non-negative integer no larger than **10,000**, and the window end (`offset + page size`) no larger than **1,000,000**. A request with no `limit()`, one outside those bounds, or a non-numeric one is served normally with no count headers, since counting an unbounded page would defeat the point of paging.

Full-text and autocomplete queries use the same paging syntax. The page window counts eligible records after record filtering, rather than raw full-text hits. Harper fetches more ranked batches to fill that window when needed. A page can contain fewer records when no further matches remain; reaching a search work or time limit fails the query. A failure detected before response headers can set an error HTTP status. After streaming starts, the response retains HTTP 200 and a failed JSON-array stream is cut off and aborted—with a best-effort `{ "error": "ErrorName: message" }` element or with no terminal diagnostic if interrupted mid-record—so treat a stream or JSON-parse error, or a terminal `error` element, as a failed page rather than a record; see [When a Streamed Response Fails](./content-types.md#when-a-streamed-response-fails). For other formats, detect terminal error records or stream and decoding failures as well. Neither status 200 nor count headers prove that a page completed successfully. Each page request runs a new query, so concurrent changes can cause repeats or omissions between pages. See [Full-text query execution](../resources/query-optimization.md#full-text-search-work-and-paging) for search work limits and recovery guidance.

The count-header guardrails do not override query-specific limits such as the full-text work budget.

### Requesting a count

Send a `Prefer` header on a `GET` (or `HEAD`) request to a collection:

| Value             | Meaning                                                                                                                                                                                                                                                                                                                         |
| ----------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `count=exact`     | The exact number of matching records when the query plan can count them. Scans the full matched set, so it is off by default (see [below](#enabling-exact-counts)) and served as an estimate unless enabled for the REST interface. When enabled, full-text and other custom-index queries report an unavailable total instead. |
| `count=estimated` | A fast planner/table estimate. Cheap, approximate.                                                                                                                                                                                                                                                                              |

```http
GET /Product/?category=software&limit(0,25)
Prefer: count=exact
```

### Count response headers

The count is returned in [RFC 7233](https://datatracker.ietf.org/doc/html/rfc7233)-style response headers alongside the page body:

| Header               | Example           | Description                                                                                   |
| -------------------- | ----------------- | --------------------------------------------------------------------------------------------- |
| `Content-Range`      | `items 0-24/1234` | The 0-based, inclusive range of records returned (`start-end`) out of the total matching set. |
| `Range-Unit`         | `items`           | The unit used by `Content-Range`.                                                             |
| `Preference-Applied` | `count=exact`     | The count mode the server applied (`exact` or `estimated`).                                   |

```http
HTTP/1.1 200 OK
Content-Range: items 0-24/1234
Range-Unit: items
Preference-Applied: count=exact
```

The response status is always `200` — `Content-Range` is informational (Harper does not use `206 Partial Content`). A `HEAD` request with a `count` preference returns the count headers with no body — it saves transferring the page, but `count=exact` still scans the matched set (subject to the same guardrails), so it is a bandwidth-saving pre-flight, not a low-cost counting shortcut. When CORS is enabled, these three headers are added to `Access-Control-Expose-Headers` so browser clients can read them cross-origin.

### Unavailable totals

The total is reported as `*` (for example `Content-Range: items 0-24/*`) when it cannot be produced — an exact scan that hits its guardrail (counting the tail past the requested page is bounded by a 1,000,000-row cap and a ~1-second budget, and abandons the total rather than truncating the page), an enabled exact-count request using a full-text or other custom index, or a query with no cardinality estimate (for example a `!=` or `=ct=` (contains) condition). `Preference-Applied` still echoes the requested mode, so an unavailable total (`.../*`) is distinct from a request that asked for no count.

Full-text and autocomplete queries cannot provide an exact total. With REST exact counting enabled, `Prefer: count=exact` returns an unavailable total (`.../*`) and `Preference-Applied: count=exact`. With exact counting disabled (the default), the request uses estimated mode and `Preference-Applied: count=estimated`; its total is the planner estimate when available, or `*`. An estimated count may use the planner estimate when the query has no opaque row or vector filter. See [Full-text query execution](../resources/query-optimization.md#full-text-search-work-and-paging).

### Enabling exact counts

Because an exact count scans the full matched set, it is **off by default**. Enable it in an application's REST configuration via the [`exactCount` option](./overview.md#configuration):

```yaml
rest:
  exactCount: true
```

Without it, a `count=exact` request is served as an estimate (the response reports `Preference-Applied: count=estimated`). Estimated counts do not require `exactCount`; when no estimate is available, the total is reported as `*`.

<VersionBadge version="v4.3.0" />

## Relationships and Joins

<VersionBadge version="v4.3.0" />

Harper supports querying across related tables through dot-syntax chained attributes. Relationships must be defined in the schema using `@relationship`.

**Schema example**:

```graphql
type Product @table @export {
	id: Long @primaryKey
	name: String
	brandId: Long @indexed
	brand: Brand @relationship(from: "brandId")
}
type Brand @table @export {
	id: Long @primaryKey
	name: String
	products: [Product] @relationship(to: "brandId")
}
```

**Query by related attribute** (INNER JOIN behavior):

```http
GET /Product/?brand.name=Microsoft
GET /Brand/?products.name=Keyboard
```

To combine several conditions on one to-many relationship, see [Conditions on a To-Many Relationship](#conditions-on-a-to-many-relationship).

### Nested Select with Joins

Relationship attributes are not included by default. Use `select()` to include them:

```http
GET /Product/?brand.name=Microsoft&select(name,brand)
GET /Product/?brand.name=Microsoft&select(name,brand{name})
GET /Product/?name=Keyboard&select(name,brand{name,id})
```

Selecting a relationship without an outer dot-syntax filter on it behaves as a LEFT JOIN: parents remain present even when there are no related records. For a singular foreign key that is null or references a missing record, the relationship property is omitted. An outer filter joined with `&`, such as `products.price=ge=number:30`, instead removes parents without a qualifying product and also narrows the selected products; with several such filters on one relationship, the selection keeps the products that meet [any one of them](#what-select-returns). An outer filter inside an OR only decides which parents match. A filter inside `select(...,products[...])` only narrows the projected products; it does not remove a parent. See the [worked scenarios](#filtering-and-paging-each-relationship) below.

### Filtering and Paging Each Relationship

:::note Pending release

Targeted for v5.4.0; not released yet. See [Honor nested relationship filters and pagination](https://github.com/HarperFast/harper/pull/3279), [Fix wrong rows, unfiltered selects and ignored sorts in relationship queries](https://github.com/HarperFast/harper/pull/3775), and [Make each relationship condition existential, and add relationship[...] for conditions one related record must meet](https://github.com/HarperFast/harper/pull/3927).

:::

Use square brackets inside `select()` to apply conditions, sort, and pagination to each parent's related records.

**An outer relationship filter joined with `&` also narrows that relationship's nested results.** A filter inside an OR [does not](#what-select-returns). For example, `products.price=ge=number:30` selects brands with a qualifying product and restricts their selected products to those costing at least 30. **You do not need to repeat that price filter inside `products[...]`.** Add a nested condition only when you want to narrow the already-eligible products further without removing their parents.

The following scenarios use this self-contained schema, including string product IDs and an indexed price field. In a fresh application, use this schema instead of the earlier Brand/Product example; do not combine the two definitions:

```graphql
type Brand @table @export {
	id: Int @primaryKey
	name: String @indexed
	products: [Product] @relationship(to: "brandId")
}

type Product @table @export {
	id: ID @primaryKey
	brandId: Int @indexed
	name: String
	price: Int @indexed
}
```

Use this sample data:

| Brand ID | Brand         | Product ID | Product  | Price |
| -------- | ------------- | ---------- | -------- | ----- |
| 42       | Acme          | p1         | Cable    | 10    |
| 42       | Acme          | p2         | Keyboard | 35    |
| 42       | Acme          | p3         | Dock     | 60    |
| 43       | Budget Basics | p4         | Mouse    | 15    |
| 44       | Studio Gear   | p5         | Stand    | 45    |
| 44       | Studio Gear   | p6         | Monitor  | 120   |

Each response below contains only the requested fields. Parent order is shown for this sample; the nested `sort(price)` orders products within each brand, not the brands themselves.

#### Keep every brand; show its cheapest product costing at least 30

The price filter is inside the relationship selection, so Budget Basics remains in the response with an empty product list.

```http
GET /Brand/?select(id,name,products[price=ge=number:30&sort(price)&limit(1)&select(id,name,price)])
```

Response:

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
		"id": 43,
		"name": "Budget Basics",
		"products": []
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

#### Return only qualifying brands; inherit the price filter

The outer price filter removes Budget Basics and also removes cheaper products from the nested candidates. The nested selection only needs sorting, a limit, and a projection; repeating the price filter is unnecessary.

```http
GET /Brand/?products.price=ge=number:30&select(id,name,products[sort(price)&limit(1)&select(id,name,price)])
```

Response:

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

#### Use a stricter condition for the displayed products

Both Acme and Studio Gear qualify because each has a product costing at least 30. The additional nested condition displays only products costing at least 100. Acme remains with an empty array: the nested condition does not remove a parent. It further narrows the inherited candidates; it cannot restore products excluded by the outer filter.

```http
GET /Brand/?products.price=ge=number:30&select(id,name,products[price=ge=number:100&sort(price)&limit(1)&select(id,name,price)])
```

Response:

```json
[
	{
		"id": 42,
		"name": "Acme",
		"products": []
	},
	{
		"id": 44,
		"name": "Studio Gear",
		"products": [
			{
				"id": "p6",
				"name": "Monitor",
				"price": 120
			}
		]
	}
]
```

#### Page through each brand's qualifying products

After the outer price filter and per-brand sort, `limit(1,2)` skips the first eligible product and returns the second for each qualifying brand. Acme returns Dock, not Keyboard; Studio Gear returns Monitor, not Stand. The offset applies independently to each brand.

```http
GET /Brand/?products.price=ge=number:30&select(id,name,products[sort(price)&limit(1,2)&select(id,name,price)])
```

Response:

```json
[
	{
		"id": 42,
		"name": "Acme",
		"products": [
			{
				"id": "p3",
				"name": "Dock",
				"price": 60
			}
		]
	},
	{
		"id": 44,
		"name": "Studio Gear",
		"products": [
			{
				"id": "p6",
				"name": "Monitor",
				"price": 120
			}
		]
	}
]
```

#### Bound parent pages and use stable sorting

The examples above focus on child selection. For a production collection, also limit the parents: a nested `limit(1)` bounds products per brand, not the number of brands. For example, return up to 20 qualifying brands with one product each:

```http
GET /Brand/?products.price=ge=number:30&sort(name,id)&limit(0,20)&select(id,name,products[sort(price,id)&limit(1)&select(id,name,price)])
```

With the sample data, the response is:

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

The outer `sort(name,id)` orders brands; the nested `sort(price,id)` orders products within each brand. Use a unique field such as `id` as the final sort key so equal names or prices have a deterministic order. This does not prevent records moving between offset pages when data changes between requests.

<VersionBadge type="changed" version="v5.4.0" /> An outer sort can also traverse a to-many relationship — for example, `GET /Brand/?products.price=ge=number:30&sort(products.name,id)` — to order parent records by their related values, unlike a nested selection sort (`products[sort(price)]`), which orders the children within each parent and not the parents. Each parent's sort key is the list of its related records' values in relationship order: the related records' primary-key order in the foreign-key index for a `@relationship(to: ...)` field (not sorted by the target attribute or reduced to a min/max), or the stored foreign-key array order for a `@relationship(from: ...)` array. An outer relationship filter such as `products.price=ge=number:30` restricts which parents match and (when joined with `&`) which children `select()` returns, but does not narrow the related records loaded into each parent's sort key: on the sample data above, Acme's `products.name` key is `['Cable', 'Keyboard', 'Dock']` (from `p1`, `p2`, `p3`) and Studio Gear's is `['Stand', 'Monitor']` (`p5`, `p6`), so `sort(products.name,id)` returns Acme (`42`) before Studio Gear (`44`) and `sort(-products.name,id)` reverses that order. Lists compare element by element (`['alpha']` < `['alpha', 'delta']` < `['bravo']`). A parent with no related records has an empty list (`[]`), a related record that omits the sort attribute (or an unresolved ID in a `@relationship(from: ...)` array without `filterMissing`) produces `undefined` at that position, and an explicit `null` attribute produces `null`: both `null` and `undefined` sort before booleans, numbers, and strings (`[]` and `[undefined]` compare as equal because reading past the end of a shorter array yields `undefined`). Across multiple to-many hops, each hop produces a list in relationship order, so two to-many hops compare a nested list of lists per parent (`[]` < `[[], ['a']]` < `[['b']]`). List-per-parent sorting runs in memory when the target attribute is not `@indexed` (with a condition or `allowFullScan: true`), when a more selective condition on another attribute leads the query, or when `enforceExecutionOrder: true` is set, loading the related records for every matched parent; if the target attribute is `@indexed` (such as `products.price`) and no more selective condition on another attribute leads the query, Harper instead drives the scan from the related table's index join (yielding each parent at its first matching index entry and, when unconditional, omitting parents with no related records). Note that, unlike a nested `select` sort, an outer `sort` does not currently enforce `attribute_permissions` on the related sort attribute, so restricting read access to a child attribute does not prevent ordering parent records by it.

Keep relationship lookup fields and outer filter fields indexed, and project only the fields the client needs. The sample schema indexes `brandId`, `price`, and `Brand.name`. Nested sorting can use an unindexed child field because it orders the already-related candidates. A child sort may still collect and sort all eligible related records before returning its page; an index on `price` does not guarantee an index-ordered nested scan. Keep parent pages small and consider a separately paginated child endpoint for very large relationships. Unsorted nested limits can stop early, but are appropriate only when child order does not matter.

#### Combine OR filters with child sorting and pagination

Always group OR conditions inside the relationship selection when combining them with query functions, then separate the sort, page, and projection options with `&`. This request selects products costing less than $30 **or** at least $60, sorts each brand's matches by descending price (then `id`), skips its first match, and returns at most one more:

```http
GET /Brand/?sort(name,id)&limit(0,20)&select(id,name,products[[price=lt=number:30|price=ge=number:60]&sort(-price,id)&limit(1,2)&select(id,name,price)])
```

The literal `|` is the OR operator in the query syntax; encode individual values rather than the assembled expression. The inner `[price=lt=number:30|price=ge=number:60]` groups only the price conditions; the following `sort()`, `limit()`, and `select()` options apply to the combined matches.

```json
[
	{
		"id": 42,
		"name": "Acme",
		"products": [
			{
				"id": "p1",
				"name": "Cable",
				"price": 10
			}
		]
	},
	{
		"id": 43,
		"name": "Budget Basics",
		"products": []
	},
	{
		"id": 44,
		"name": "Studio Gear",
		"products": []
	}
]
```

Acme's matching products sort to Dock ($60), then Cable ($10), so `limit(1,2)` returns Cable. Budget Basics and Studio Gear each have only one match, leaving an empty child page after the offset. All three brands remain because these are nested filters; there is no outer relationship filter to remove parents. Use `limit(0,3)` to see the unskipped matches: Acme returns Dock and Cable, Budget Basics returns Mouse, and Studio Gear returns Monitor.

#### Nested option reference

| Nested option      | Behavior                                                                                                                                                                                                                  |
| ------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Conditions         | Qualify children of the selected relationship; combine with `&` (AND), `\|` (OR), and [groups](#grouping). Conditions through a further relationship follow the [top-level rules](#conditions-on-a-to-many-relationship). |
| `sort(price)`      | Order that parent's eligible children before pagination.                                                                                                                                                                  |
| `limit(end)`       | Return at most `end` children per parent.                                                                                                                                                                                 |
| `limit(start,end)` | Skip `start` eligible children and return at most `end - start`.                                                                                                                                                          |
| `select(id,price)` | Project fields from returned children; omit it to return whole child records.                                                                                                                                             |

Use a non-negative safe-integer window; invalid bounds such as negative or fractional values return HTTP 400; `limit(0)` returns no children without reading them; an absent foreign key keeps its missing-value shape. A missing singular relationship remains absent. For array-valued foreign keys, pagination alone preserves missing target positions; adding conditions or a sort drops missing targets. Child conditions and sort fields remain subject to read permissions.

A condition that traverses another relationship qualifies the immediate child; it does not narrow that child's projected descendants. It follows the same rules as a [top-level condition](#conditions-on-a-to-many-relationship): separate conditions on a grandchild relationship may each be met by a different grandchild, and a `relationship[...]` group requires one grandchild to meet all of them. To filter or page grandchildren, put those constraints on the grandchild's own bracket selection. Outer filters joined with `&` are still inherited; one inside an OR is not.

For source-backed caches, eligibility and sort keys use local cached entries, as in a top-level table query. Returned children can refresh from source; a refreshed child that no longer matches, or has been deleted, does not consume offset or limit. A locally rejected child is not fetched to discover whether its source value now matches. Ordering is not recomputed from refreshed source values.

Unsorted pagination can stop when the requested page is filled. Sorting or a predicate with few matches can still examine all related candidates; a small output limit does not guarantee a small scan.

Nested filters require a table-backed relationship. Filters on plain JSON projections or custom non-table resources, and full-text predicates inside a relationship selection, return HTTP 400 instead of being silently ignored. Projection-only selections and sorting/pagination of plain JSON arrays remain supported. Earlier versions accepted nested filters and pagination but could silently ignore them and return all related children; this correction can reduce child arrays and reject previously ignored unsupported options. For how several outer conditions on one relationship combine in v5.4.0, see [Conditions on a To-Many Relationship](#conditions-on-a-to-many-relationship).

The [Resource API](../resources/resource-api.md#constraining-related-records) accepts the same options in a nested selection object.

### Many-to-Many Relationships

Many-to-many relationships can be modeled with an array of foreign key values, without a junction table:

```graphql
type Product @table @export {
	id: Long @primaryKey
	name: String
	resellerIds: [Long] @indexed
	resellers: [Reseller] @relationship(from: "resellerIds")
}
```

```http
GET /Product/?resellers.name=Cool Shop&select(id,name,resellers{name,id})
```

The array order of `resellerIds` is preserved when resolving the relationship.

### Conditions on a To-Many Relationship

<VersionBadge type="changed" version="v5.4.0" />

:::note Pending release

Targeted for v5.4.0; not released yet. See [Make each relationship condition existential, and add relationship[...] for conditions one related record must meet](https://github.com/HarperFast/harper/pull/3927).

:::

The Brand examples in this section use the [sample brands and products](#filtering-and-paging-each-relationship): Acme sells a Cable for 10, a Keyboard for 35, and a Dock for 60; Budget Basics sells a Mouse for 15; Studio Gear sells a Stand for 45 and a Monitor for 120.

#### Separate conditions may match different related records

Each condition joined with `&` on a to-many relationship is met by some related record, which can differ from the one that meets another condition. Conditions on an array attribute work the same way. This request returns Acme, which has a Keyboard and has a Cable:

```http
GET /Brand/?products.name=Keyboard&products.name=Cable
```

Likewise, `products.name=Cable&products.price=ge=number:30` returns Acme: it has a Cable, and it has products costing at least 30, though the Cable is not one of them. A collection `DELETE` matches records by the same rule. Before v5.4.0, whether such conditions had to be met by one related record depended on which condition Harper evaluated first.

#### Conditions one related record must meet

<VersionBadge version="v5.4.0" />

When one related record must meet several conditions, put them in brackets after the relationship name, like MongoDB's `$elemMatch`:

```http
GET /Brand/?products[name=Cable&price=ge=30]
GET /Brand/?products[name=Keyboard&price=ge=30]
```

The first request returns `[]`: no product is a Cable that costs at least 30. The second returns Acme, whose Keyboard costs 35. Use this form for a collection `DELETE` that must not remove a parent whose conditions are met by different related records.

Inside the brackets:

- Conditions name attributes of the related table: `price`, not `products.price`. A value converts to that attribute's schema type, so `price=ge=30` needs no `number:` prefix; keep `number:` on a dotted path such as `products.price=ge=number:30`.
- Conditions combine with `&`, `|`, and parenthesized or bracketed groups. `products[name=Mouse|price=ge=100]` returns Budget Basics and Studio Gear.
- Brackets can nest another relationship and can follow a relationship path, as [the next section](#conditions-through-several-relationships) shows.

The name before the brackets must be a relationship, the brackets must hold at least one condition, and no condition in them can use a full-text comparator such as `matches`; otherwise Harper returns HTTP 400. On a to-one relationship, which has one related record, brackets match the same records as separate conditions. Brackets after a relationship name inside `select()` keep their meaning as a [nested relationship query](#filtering-and-paging-each-relationship).

Querying through a relationship, by a dotted path or in brackets, needs read permission on the related table and on each related attribute a condition names. Without it, Harper returns HTTP 403.

#### Conditions through several relationships

In this schema, each company has departments and each department has employees:

```graphql
type Company @table @export {
	id: ID @primaryKey
	departments: [Department] @relationship(to: "companyId")
}

type Department @table @export {
	id: ID @primaryKey
	companyId: ID @indexed
	employees: [Employee] @relationship(to: "departmentId")
}

type Employee @table @export {
	id: ID @primaryKey
	departmentId: ID @indexed
	tag: String @indexed
	level: Int @indexed
}
```

With these records:

| Company | Department | Employee | Tag    | Level |
| ------- | ---------- | -------- | ------ | ----- |
| c1      | d1         | e1       | oncall | 1     |
| c1      | d1         | e2       | mentor | 4     |
| c2      | d2         | e3       | oncall | 3     |
| c3      | d3         | e4       | oncall | 1     |
| c3      | d4         | e5       | mentor | 5     |

where the brackets go decides which conditions one record must meet:

| `GET /Company/?...`                                                        | Matches    | Why                                                         |
| -------------------------------------------------------------------------- | ---------- | ----------------------------------------------------------- |
| `departments.employees.tag=oncall&departments.employees.level=ge=number:3` | c1, c2, c3 | each condition may be met by a different department         |
| `departments[employees.tag=oncall&employees.level=ge=number:3]`            | c1, c2     | one department must meet both, possibly by different people |
| `departments[employees[tag=oncall&level=ge=3]]`                            | c2         | one employee must meet both                                 |
| `departments.employees[tag=oncall&level=ge=3]`                             | c2         | the same as the previous row                                |

#### What `select()` returns

An outer condition on a relationship also narrows which related records `select()` returns for that relationship:

- Conditions joined with `&` keep the related records that meet at least one of them. A bracketed group counts as one condition, met by a record that meets the whole group, including any `|` inside it.
- A condition inside an OR narrows nothing: it only decides which parents match. A condition joined with `&` beside the OR still narrows.

```http
GET /Brand/?products.name=Keyboard&products.price=ge=number:30&select(id,products{name})
GET /Brand/?products[name=Keyboard&price=ge=30]&select(id,products{name})
GET /Brand/?(products.name=Cable|id=44)&select(id,products{name})
```

The first request returns Acme with its Keyboard and Dock: the Keyboard meets both conditions, and the Dock meets the price condition. The second returns Acme with only its Keyboard. The third returns Acme with all three of its products and Studio Gear with its Stand and Monitor, while `products.name=Cable&select(id,products{name})` returns Acme with only its Cable. Adding `products.price=ge=number:30&` before the third request's OR returns Acme with its Keyboard and Dock (its Cable meets the OR) and Studio Gear with its Stand and Monitor.

In v5.3.5, the first request returned Acme with only its Keyboard, and the third returned Acme with only its Cable and Studio Gear with an empty `products` array.

## Property Access via URL

<VersionBadge type="changed" version="v4.5.0" />

Access a specific property of a record by appending it with dot syntax to the record id:

```http
GET /MyTable/123.propertyName
```

This only works for declared properties — a table's schema attributes, or a programmatic Resource's [`static properties`](/reference/v5/resources/resource-api#static-properties-recordstring-jsonschemafragment) <VersionBadge type="changed" version="v5.2.0" />. As of v4.5.0, dots in URL paths are no longer interpreted as property access for undeclared properties, allowing URLs to generally include dots without being misinterpreted. The suffixes `.json`, `.cbor`, `.msgpack`, and `.csv` are reserved as content-type selectors and take precedence over a property of the same name.

## `directURLMapping` Option

<VersionBadge version="v4.5.0" />

Resources can be configured with `directURLMapping: true` for more direct URL path handling. When enabled, the URL path is mapped more directly to the resource without the default query parameter parsing semantics. See [Database / Schema](../database/schema.md) for configuration details.

## See Also

- [REST Overview](./overview.md) — HTTP methods, URL structure, and caching
- [Headers](./headers.md) — Request and response headers
- [Content Types](./content-types.md) — Encoding formats
- [Database / Schema](../database/schema.md) — Defining schemas, relationships, and indexes
