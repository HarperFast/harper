---
section: 'Configuration'
---

### Live Configuration Changes Keep Applying After Back-to-Back Writes

Harper writes `harper-config.yaml` by replacing the file. On Linux, two replacements in quick succession, such as two [`set_configuration`](/reference/v5/configuration/operations#set-configuration) calls in a row, could leave a thread no longer noticing later edits to the file. The settings it applies live (logging, `models`, sharding and full-text telemetry) then stopped changing until a restart. Each thread now re-opens its watch when the file it was watching is replaced.
