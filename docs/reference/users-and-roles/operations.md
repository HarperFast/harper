---
id: operations
title: Operations
sidebar_position: 30
sidebar_label: 'Operations'
---

<!-- Source: versioned_docs/version-4.7/developers/operations-api/users-and-roles.md (operations API reference) -->

## Roles

### List Roles

_Restricted to `super_user` roles._

```json
{
	"operation": "list_roles"
}
```

### Add Role

_Restricted to `super_user` roles._

- `role` _(required)_ — Name for the new role.
- `permission` _(required)_ — Permissions object. See [Permission Structure](./overview#permission-structure).
  - `super_user` _(optional)_ — If `true`, grants full access. Defaults to `false`.
  - `structure_user` _(optional)_ — Boolean or array of database names. If `true`, can create/drop databases and tables. If array, limited to specified databases.
  - `operations` _(optional)_ — Array of operation names and/or permission group names (`read_only`, `standard_user`) this role may call. When set, any unlisted operation is denied. See [Operation Permissions](./overview#operation-permissions).

```json
{
	"operation": "add_role",
	"role": "developer",
	"permission": {
		"super_user": false,
		"structure_user": false,
		"dev": {
			"tables": {
				"dog": {
					"read": true,
					"insert": true,
					"update": true,
					"delete": false,
					"attribute_permissions": [
						{
							"attribute_name": "name",
							"read": true,
							"insert": true,
							"update": true
						}
					]
				}
			}
		}
	}
}
```

### Alter Role

_Restricted to `super_user` roles._

- `id` _(required)_ — The `id` of the role to alter (from `list_roles`).
- `role` _(optional)_ — New name for the role.
- `permission` _(required)_ — Updated permissions object.

```json
{
	"operation": "alter_role",
	"id": "f92162e2-cd17-450c-aae0-372a76859038",
	"role": "another_developer",
	"permission": {
		"super_user": false,
		"structure_user": false,
		"dev": {
			"tables": {
				"dog": {
					"read": true,
					"insert": true,
					"update": true,
					"delete": false,
					"attribute_permissions": []
				}
			}
		}
	}
}
```

### Drop Role

_Restricted to `super_user` roles. Roles with associated users cannot be dropped._

- `id` _(required)_ — The `id` of the role to drop.

```json
{
	"operation": "drop_role",
	"id": "developer"
}
```

## Users

### List Users

_Restricted to `super_user` roles._

```json
{
	"operation": "list_users"
}
```

### User Info

Returns user data for the currently authenticated user. Available to all roles.

From v5.4.0, requests trusted by [`authorizeLocal` or the operations API domain socket](../security/configuration.md#local-request-identity) return `username: "local"` for the built-in super user.

```json
{
	"operation": "user_info"
}
```

### Add User

_Restricted to `super_user` roles._

- `role` _(required)_ — Role name to assign.
- `username` _(required)_ — Username. Cannot be changed after creation.
- `password` _(required)_ — Plain-text password. Harper encrypts it on receipt.
- `active` _(required)_ — Boolean. If `false`, user cannot access Harper.

```json
{
	"operation": "add_user",
	"role": "role_name",
	"username": "hdb_user",
	"password": "password",
	"active": true
}
```

<VersionBadge type="changed" version="v5.4.0" />

The username `local` is reserved for [requests trusted by their transport](../security/configuration.md#local-request-identity). `add_user` rejects it with HTTP 400: `'local' is a reserved username: it identifies requests trusted by their transport (authorizeLocal, the operations domain socket)`.

A stored user named `local` created before this change still authenticates as an ordinary stored user and can be altered or dropped. To avoid confusing it with the built-in identity, create a replacement under another name, update clients to use it, then drop the old user. Usernames cannot be changed in place.

### Alter User

_Restricted to `super_user` roles._

- `username` _(required)_ — Username to modify.
- `password` _(optional)_ — New password.
- `role` _(optional)_ — New role name.
- `active` _(optional)_ — Enable/disable user access.

```json
{
	"operation": "alter_user",
	"role": "role_name",
	"username": "hdb_user",
	"password": "new_password",
	"active": true
}
```

### Drop User

_Restricted to `super_user` roles._

```json
{
	"operation": "drop_user",
	"username": "harper"
}
```

<VersionBadge type="changed" version="v5.5.0" />

A user added again under a dropped user's name does not inherit the dropped user's credentials: `add_user` records when it ran as the user's `credentials_since` (shown by `list_users`), and an operation token, refresh token, login token or session cookie issued before it is refused. One exception: the admin user an install creates carries no `credentials_since`, so if a newly installed node joins a cluster using the same admin name after that admin was dropped and added again, its record can replace the stamped one and the earlier admin's credentials are accepted again. The comparison uses each node's clock, so a credential issued by a node whose clock runs ahead, or by a node that has not yet received the drop and re-add, is also still accepted until it expires.

## Related

- [Overview](./overview)
- [Configuration](./configuration)
