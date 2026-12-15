---
section: 'Configuration'
---

### The Unix Domain Sockets Are Served by uWebSockets

With [`tls.unixDomainSockets`](/reference/v5/configuration/options#tls) enabled, the socket each worker thread opens for a secure HTTP port is now served by uWebSockets instead of the Node.js HTTP server. A proxy on the same host forwards to it as before. To go back to the Node.js HTTP server, set [`http.domainSocketServer`](/reference/v5/http/configuration#httpdomainsocketserver) to `node` (or `HTTP_DOMAINSOCKETSERVER=node`) and restart. The `HARPER_UWS_UDS` environment variable is gone.

These sockets accept request headers up to `http.maxHeaderSize`, as the Node.js HTTP server does, but at most 98 header fields in a request, counting `Host`, where the Node.js HTTP server accepts up to 2000; a request with more gets a `400` from the uWS server. Set `http.domainSocketServer` to `node` if clients send more. The operations API's socket, the HTTP/2 socket and the sockets of a port that verifies client certificates stay on the Node.js HTTP server, and so do the sockets of a port with [`server.upgrade()`](/reference/v5/http/api#serverupgradelistener-options) middleware, which runs there before the handshake as it always has, or with a server registered through `server.http(server)`, such as a legacy Fastify application. If uWebSockets cannot load or cannot listen, the socket is served by the Node.js HTTP server, with a warning or an error in the log, instead of stopping the worker.

On the uWS HTTP server (this socket, and `HARPER_UWS_HTTP`):

- A legacy Fastify route reached through `HARPER_UWS_HTTP` now sees the client's address instead of `127.0.0.1`, and is authorized as the user Harper already resolved for the request, as on the Node.js HTTP server, instead of checking the request's credentials again.
- Static files and `Blob` responses are streamed as the client reads them, instead of being read into memory whole first.
- `request.withNodeAdapter()` works, as on the Node.js HTTP server.
