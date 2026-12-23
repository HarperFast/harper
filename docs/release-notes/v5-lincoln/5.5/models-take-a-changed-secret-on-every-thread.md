---
section: 'Models'
---

### Models Take a Changed Secret on Every Thread

A `restart_service` of `http_workers` re-reads the secrets store, but only the new workers rebuilt their `models` entries with it: a model called from the main thread kept sending the old API key after a rotation, and kept sending it after the secret was deleted. The main thread now re-applies the `models` block too. An entry whose `${VAR_NAME}` resolves to a different value is rebuilt with it, and an entry whose credential variable is no longer set or is now empty is removed with a warning instead of keeping the old key. An entry whose backend is a module still takes the change on the next restart, unless that restart carries the old value over: see [How each tier sees a change](/reference/v5/security/secrets#how-each-tier-sees-a-change). See [Credentials](/reference/v5/models/overview#credentials) ([harper#4471](https://github.com/HarperFast/harper/issues/4471)).
