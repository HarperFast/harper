---
section: 'Resource API'
---

### Deprecated Fields Reach OpenAPI and MCP

A field declared `@deprecated(reason: "...")` in a schema now keeps that declaration instead of Harper ignoring it. `Table.attributes` exposes it as `deprecated: { reason, sunset }`, it survives restarts, and the OpenAPI document and MCP tool schemas mark the property `deprecated: true` with the reason in its description. An optional `sunset` argument records the date after which the field may be removed. The field reads, writes and indexes as before. A `sunset` that is not a valid date fails the schema load; other mistakes in a `@deprecated`, and a `@deprecated` on a primary key, are logged as warnings and ignored. See [`@deprecated`](/reference/v5/database/schema#deprecated) ([harper#4681](https://github.com/HarperFast/harper/issues/4681)).
