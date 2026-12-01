---
section: 'MCP'
---

### MCP Results Omit User Credentials

An MCP operation request that names `system.hdb_user` (a `search_*` or `read_audit_log` call with that `database` and `table`, or a `sql` statement that mentions `hdb_user`) now returns the records without the `password`, `hash`, `hash_function` and `refresh_token` fields, the same fields `list_users` removes. Before, a super_user MCP session got every user's stored password hash into the model's context from these calls. The rest of the `system` database stays readable, and an explicit `mcp.operations.allow` does not change this. See [Default-allow list](/reference/v5/mcp/tools-and-resources#default-allow-list) ([harper#4017](https://github.com/HarperFast/harper/issues/4017)).
