---
section: Storage
---

### Restarting After an Unclean Shutdown No Longer Re-Applies Saved Writes

After a crash or forced kill, Harper replays its transaction log to restore writes the database had not yet saved. The replay could also re-apply writes the database had already saved. Records re-applied this way were left out of full-text search results, and an `add` increment on them was counted twice. Replay now leaves a record unchanged when the record shows it already holds the write. A record that an earlier restart already affected keeps the missing search result or the extra increment until it is written again.
