---
section: 'Configuration'
---

### Configuration Changes Keep Applying When a Replacement Reuses the File's Inode Number

5.4 made the configuration watch follow `harper-config.yaml` across back-to-back replacements, by noticing when the file at the path is no longer the one it watches. That check compares inode numbers, and ext4, the usual Linux filesystem, often gives the second replacement the number the first one freed. The watch then stayed on the deleted file, and the settings Harper applies without a restart (logging, `models`, sharding and full-text telemetry) stopped changing until a restart, for example after two [`set_configuration`](/reference/v5/configuration/operations#set-configuration) calls in a row. On Linux, each thread now re-opens its watch whenever the file it watches is deleted or replaced.
