---
section: 'Configuration'
---

### A Component's Nested Port Is Updated After a Payload Deploy

Keeping `_` in component names made [`set_configuration`](/reference/v5/configuration/operations#set-configuration) nest a `<component>_<key>_port` such as `my-app_network_port` under the component only when its entry has a `package`. A payload deploy removes `package` from the entry, so the port was written to a new root entry named `my-app_network` and the component's own `my-app.network.port` kept its old value. The port now nests whenever the entry already holds that setting as a map. A root entry already written as `my-app_network` keeps taking the port, so move its value back into the component's entry and remove it.
