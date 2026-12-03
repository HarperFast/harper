---
section: 'Security'
---

### A Role Can Be Granted Secret Writes

A role that is not `super_user` can now call `set_secret`, `delete_secret` and `get_secrets_public_key` when its `operations` allowlist names them, so a deploy pipeline can rotate its application's credentials without `super_user`. The grant is write-only: `grant_secret`, `revoke_secret` and `list_secrets` stay `super_user` only, and no operation a delegated role can call returns a value. Such a role can write a global (`processEnv: true`) secret only under a name Harper, Node.js and the tools Harper runs do not read from the environment, so it cannot set `NODE_OPTIONS`, `PATH`, a `HARPER_` variable or a configuration key that way. A deploy's literal `credentials` token is stored as a secret, so a role that lists `set_secret` beside `deploy_component` can now pass one, and a role that lists only `deploy_component` still cannot. See [Delegating secret writes](/reference/v5/security/secrets#delegating-secret-writes) ([harper#4613](https://github.com/HarperFast/harper/issues/4613)).
