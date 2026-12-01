---
section: Storage
---

### Restarting After an Unclean Shutdown No Longer Re-Applies Saved Writes

After a crash or forced kill, Harper replays its transaction log to restore writes the database had not yet saved. The replay could also re-apply writes the database had already saved. Records re-applied this way were left out of full-text search results, and an `add` increment on them was counted twice. Replay now leaves a record unchanged when the record shows it already holds the write. Records an earlier restart already affected are not repaired: the next write to such a record brings it back into search results, but an extra increment stays until the field is set to its correct value.
