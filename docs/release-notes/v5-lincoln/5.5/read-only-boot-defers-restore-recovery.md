---
section: 'Backups'
---

### Read-Only Startup Skips Restore Publication and Recovery

Starting Harper in read-only mode (`HARPER_READONLY`, `--readonly`, or `storage.readOnly`) now skips startup restore finalization and recovery instead of running pending `on_restart` restores or removing restore records and staging directories. Live databases, blob roots, backup repositories and pins, restore receipts, markers, staging directories, and extraction locks stay untouched on disk, restore safe mode is not entered for a pending `on_restart` restore that has not started an attempt (restores that already began or stopped retrying still hold components off; see [Failed attempts](/reference/v5/backups/operations#failed-attempts)), and Harper logs one warning naming the deferred restores; recovery is deferred to the next writable start. `harper start --readonly` now also runs the background server it starts in read-only mode; before, the flag applied only to the launching command. Setting `storage.readOnly` through an environment variable or command-line argument (`STORAGE_READONLY=true`, which Harper saves to its configuration file) now applies to that same start, except a first foreground run, which installs Harper; before, the main thread stayed writable until the next one. See [restoring at the next startup](/reference/v5/backups/operations#restoring-at-the-next-startup).
