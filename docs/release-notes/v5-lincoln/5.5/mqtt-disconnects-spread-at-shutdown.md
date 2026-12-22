---
section: 'MQTT'
---

### MQTT Clients Are Disconnected Over a Window at Shutdown

A stopping process, or a worker being replaced, disconnected all of its MQTT clients at the same moment, so they all reconnected together. It now spreads the disconnects over [`mqtt.shutdownDisconnectWindow`](/reference/v5/mqtt/configuration#mqttshutdowndisconnectwindow), 2 seconds by default. A restart of workers that hold MQTT clients takes up to that much longer per batch. The window always leaves six seconds of `threads.shutdownTimeout` for the rest of the shutdown, so a longer one needs a longer timeout. Set it to `0` to disconnect every client at once, as before.
