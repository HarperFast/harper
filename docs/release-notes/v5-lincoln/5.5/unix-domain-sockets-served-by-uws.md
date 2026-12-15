---
section: 'Configuration'
---

### The Unix Domain Sockets Are Served by uWebSockets

With [`tls.unixDomainSockets`](/reference/v5/configuration/options#tls) enabled, the socket each worker thread opens for a secure HTTP port is now served by uWebSockets instead of the Node.js HTTP server, using less CPU per request. A proxy on the same host forwards to it as before. To go back to the Node.js HTTP server, set [`http.domainSocketServer`](/reference/v5/http/configuration#httpdomainsocketserver) to `node` (or `HTTP_DOMAINSOCKETSERVER=node`) and restart. The `HARPER_UWS_UDS` environment variable is gone.

The operations API's socket and the HTTP/2 socket stay on the Node.js HTTP server, and so does a port with [`server.upgrade()`](/reference/v5/http/api#serverupgradelistener-options) middleware. If uWebSockets cannot load or cannot listen, the socket is served by the Node.js HTTP server, with a warning or an error in the log, instead of stopping the worker.

On the uWS HTTP server (this socket, and `HARPER_UWS_HTTP`):

- `server.upgrade()` middleware now runs before a WebSocket handshake completes, so it can refuse the handshake (with the response it writes to the socket) or add to the request the WebSocket listener sees. Middleware that hands the connection to another server is not supported there; the connection is closed with a warning.
- A legacy Fastify route now sees the client's address instead of `127.0.0.1`, and is authorized as the user Harper already resolved for the request, as on the Node.js HTTP server, instead of checking the request's credentials again.
- Static files are streamed as the client reads them, with their `Content-Length`, instead of being read into memory whole first.
- Request headers up to `http.maxHeaderSize` are accepted, as on the Node.js HTTP server, instead of 4 KiB.
