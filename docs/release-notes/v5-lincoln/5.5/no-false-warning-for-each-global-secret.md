---
section: 'Security'
---

### No False Warning for Each Global Secret

Each worker thread logged `Secret '<name>' is already set on process.env; the pre-existing environment value wins` for every global (`processEnv: true`) secret, though the value it found was the stored secret, handed down from the main thread, and no real environment variable was set. A worker now recognizes the values the main thread materialized, so the warning appears only when a real environment variable shadows a stored secret, and a later reload in the worker can rotate or remove those values ([harper#5162](https://github.com/HarperFast/harper/issues/5162)).
