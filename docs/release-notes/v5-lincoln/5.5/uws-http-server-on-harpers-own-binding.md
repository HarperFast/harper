---
section: 'Configuration'
---

### The uWS HTTP Server Runs on Harper's Own Binding

On the uWS HTTP server (`HARPER_UWS_HTTP`, and the [Unix domain sockets](/reference/v5/http/configuration#httpdomainsocketserver) it now serves by default), Harper now serves through its own native addon, built from uWebSockets, instead of uWebSockets.js. The addon installs with Harper from an optional package for your platform (`@harperfast/harper-<platform>`, at Harper's own version), so there is no uWebSockets.js to install, and one build loads on every supported Node.js version, including pointer-compression builds. On a platform with no such package, or when it is not installed, Harper serves HTTP with Node's server and logs a warning instead of failing to start. A request costs about the same server CPU as it did with uWebSockets.js. Stopping or restarting Harper no longer waits up to 10 seconds for each worker to close its uWS sockets. A uWS domain socket path too long for the platform is now skipped with an error in the log, as for the Node HTTP server, instead of stopping Harper from starting. See [shutdown](/reference/v5/configuration/options#threads).
