---
section: 'Configuration'
---

### The uWS HTTP Server Runs on Harper's Own Binding

With `HARPER_UWS_HTTP` or `HARPER_UWS_UDS` set, Harper now serves through `@harperfast/uws`, a Node-API binding over uWebSockets that installs with Harper as an optional dependency, instead of uWebSockets.js. There is no uWebSockets.js to install, and one build loads on every supported Node.js version, including pointer-compression builds. A request costs about the same server CPU as it did with uWebSockets.js. Stopping or restarting Harper no longer waits up to 10 seconds for each worker to close its uWS sockets. A uWS domain socket path too long for the platform is now skipped with an error in the log, as for the Node HTTP server, instead of stopping Harper from starting. See [shutdown](/reference/v5/configuration/options#threads).
