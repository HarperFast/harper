---
id: configuration
title: HTTP Configuration
sidebar_position: 20
sidebar_label: 'Configuration'
---

<!-- Source: versioned_docs/version-4.7/deployments/configuration.md (http section - primary) -->
<!-- Source: release-notes/v4-tucker/4.1.0.md (confirmed sessionAffinity introduction) -->
<!-- Source: release-notes/v4-tucker/4.2.0.md (confirmed http section expansion, compressionThreshold, securePort, tls section) -->
<!-- Source: release-notes/v4-tucker/4.5.0.md (confirmed http2 support) -->

The `http` section in `harper-config.yaml` controls the built-in HTTP server that serves REST, WebSocket, component, and Operations API traffic.

Harper must be restarted for configuration changes to take effect.

## Ports

### `http.port`

Type: `integer`

Default: `9926`

The port the HTTP server listens on. This is the primary port for REST, WebSocket, MQTT-over-WebSocket, and component traffic.

### `http.securePort`

Type: `integer`

Default: `null`

The port for HTTPS connections. Requires a valid `tls` section configured with certificate and key. When set, Harper accepts both plaintext (`http.port`) and TLS connections (`http.securePort`) simultaneously.

## TLS

TLS is configured in its own top-level `tls` section in `harper-config.yaml`, separate from the `http` section. It is shared by the HTTP server (HTTPS), the MQTT broker (secure MQTT), and any TLS socket servers. See [TLS Configuration](./tls) for all options including multi-domain (SNI) certificates and the Operations API override.

To enable HTTPS, set `http.securePort` and add a `tls` block:

```yaml
http:
  securePort: 9927

tls:
  certificate: ~/hdb/keys/certificate.pem
  certificateAuthority: ~/hdb/keys/ca.pem
  privateKey: ~/hdb/keys/privateKey.pem
```

## HTTP/2

### `http.http2`

<VersionBadge version="v4.5.0" />

Type: `boolean`

Default: `false`

Enables HTTP/2 for all API endpoints. HTTP/2 requires TLS, so `http.securePort` must also be set.

```yaml
http:
  http2: true
  securePort: 9927
```

## Unix Domain Sockets

### `http.domainSocketServer`

<VersionBadge version="v5.5.0" />

Type: `string` (`uws` or `node`)

Default: `uws`

Which server answers on the Unix domain socket that [`tls.unixDomainSockets`](../configuration/options.md#tls) gives each worker thread for each secure HTTP port. A proxy on the same host, such as one that terminates TLS, forwards HTTP/1.1 to these sockets.

- `uws` serves them with uWebSockets.
- `node` serves them with the Node.js HTTP server, as before v5.5.0.

uWebSockets accepts at most 98 header fields in a request, counting `Host`, and answers `400` to one with more, where the Node.js HTTP server accepts up to 2000.

Both servers read the [PROXY protocol](https://www.haproxy.org/download/2.9/doc/proxy-protocol.txt) v1 or v2 header the proxy may begin a connection with: `request.ip` is the client address it gives (none without one; `X-Forwarded-For` is not read), and a v2 header's TLS facts and verified client certificate become `request.connectionInfo`, `request.peerCertificate` and `request.authorized`, so [`http.mtls`](#httpmtls) authenticates a forwarded certificate as one Harper received itself. Each socket's metadata file declares `proxyProtocolV2: true`, and `mtls`/`mtlsRequired` for a port that verifies client certificates; the proxy enforces `mtlsRequired` when it accepts the TLS connection.

Both apply [`http.headersTimeout`](#httpheaderstimeout), [`http.timeout`](#httptimeout) and [`http.keepAliveTimeout`](#httpkeepalivetimeout) the same way, except that uWebSockets closes a connection that runs out of time, up to 4 seconds after the deadline, where the Node.js HTTP server answers `408`.

This setting does not apply on Windows, where no worker serves these sockets, or under Bun, whose own server serves them. The Node.js HTTP server serves a socket whatever this is set to when:

- the socket belongs to the operations API or to replication;
- it is the HTTP/2 socket;
- its port has [`server.upgrade()`](./api.md#serverupgradelistener-options) middleware, which can hand a connection to another server, as an external WebSocket server does;
- its port has a server registered with [`server.http(server)`](./api.md#serverhttplistener-options), such as a legacy Fastify application, which a request the port's handlers do not answer is passed to;
- uWebSockets cannot load on the platform or cannot listen on the socket. Harper logs a warning or an error and keeps serving.

This is decided when the socket starts listening: middleware or a server registered after that logs a warning and needs a restart to be served there.

To go back to the Node.js HTTP server, set `node` and restart:

```yaml
http:
  domainSocketServer: node
```

The environment variable `HTTP_DOMAINSOCKETSERVER=node` does the same.

## Timeouts and Limits

<VersionBadge type="changed" version="v5.5.0" /> These values must be whole numbers. Harper rejects a value Node.js would refuse when the configuration is set or loaded, rather than failing to start the server: a negative or fractional number, a timeout above 2147483647 ms (about 24.8 days, the longest timer Node.js schedules), or a number quoted as a string in the configuration file or an environment override (`set_configuration` converts a quoted number itself). The operations API takes any `operationsApi.network` timeout it does not set from these, and is held to the same rules.

### `http.headersTimeout`

Type: `integer`

Default: `60000` (ms)

Maximum time in milliseconds the server waits to receive the complete HTTP headers for a request, from the request's first byte (or, for a connection's first request, from when it connected). At least `1`, and no more than `http.timeout` unless `http.timeout` is `0`; with `http.timeout` unset, no more than Node.js's default request timeout of `300000`.

### `http.keepAliveTimeout`

Type: `integer`

Default: `30000` (ms)

Milliseconds of inactivity after which the server closes an idle keep-alive connection. `0` turns the timeout off. At most `2147482647`: Node.js adds one second before arming the timer.

### `http.timeout`

Type: `integer`

Default: `120000` (ms)

Maximum time in milliseconds the server waits to receive a whole request, headers and body, from its start, including time a handler spends not reading the body. A slow upload is not cut off before then. `0` turns the timeout off. On the operations API, it also bounds how long an operation forwarded to another thread may take.

### `http.maxHeaderSize`

Type: `integer`

Default: `16394` (bytes)

Maximum allowed size of HTTP request headers.

### `http.requestQueueLimit`

Type: `integer`

Default: `20000` (ms)

The maximum estimated request queue time in milliseconds. When the queue exceeds this limit, requests are rejected with HTTP 503.

## Compression

### `http.compressionThreshold`

<VersionBadge version="v4.2.0" />

Type: `number`

Default: `0` (compression disabled)

The threshold is also the on/off switch: `0` disables compression rather than compressing every response, and any non-zero byte count enables it. For clients that send `Accept-Encoding: br`, responses larger than this threshold are Brotli-compressed; Brotli is the only encoding Harper applies, so a client that accepts only `gzip` or `deflate` receives an uncompressed body. A string body, such as serialized JSON, is measured by its JavaScript `length` (UTF-16 code units) rather than its UTF-8 byte size, so text with non-ASCII characters can be over the threshold in bytes and still be sent uncompressed. A response the content type serializes as a stream (query results, for example) is compressed for those clients whenever the threshold is non-zero, regardless of size, since its size is unknown upfront; an iterable body that the content type serializes to a single buffer, such as a plain array sent as MessagePack, is compressed only above the threshold. Server-Sent Events are never compressed. `1200` bytes, about one TCP packet, is a reasonable starting value.

```yaml
http:
  compressionThreshold: 1200
```

## CORS

### `http.cors`

Type: `boolean`

Default: `false`; `harper install` writes `true` in dev mode and `false` in prod mode

Enables Cross-Origin Resource Sharing, allowing requests from different origins.

### `http.corsAccessList`

Type: `string[]`

Default: `null`

An array of allowed origin domains when CORS is enabled. When `null`, all origins are allowed.

```yaml
http:
  cors: true
  corsAccessList:
    - https://example.com
    - https://app.example.com
    - https://*.app.example.com
```

An entry is `*`, an exact origin, or an origin whose host starts with `*.` (Added in: v5.4.0), such as `https://*.app.example.com`, for a set of hosts like [preview deployments](../operations-api/operations.md#preview-deployments)' hosts. The `*` stands for exactly one DNS label, so `https://*.app.example.com` allows `https://fix-cart.app.example.com` but neither `https://app.example.com` nor `https://a.b.app.example.com`. At least two labels must follow it, so `https://*.com` matches nothing. The scheme and the port must match exactly: that entry does not allow `https://fix-cart.app.example.com:8443`. Any other entry containing `*`, such as `*.example.com` with no scheme, matches nothing. [`operationsApi.network.corsAccessList`](../configuration/options.md#operationsapi) takes the same forms.

### `http.corsAccessControlAllowHeaders`

<VersionBadge version="v4.5.0" />

Type: `string`

Default: `"Accept, Content-Type, Authorization, X-Hdb-Session"` (`X-Hdb-Session` Added in: v5.5.0)

Comma-separated list of headers allowed in the [`Access-Control-Allow-Headers`](https://developer.mozilla.org/en-US/docs/Web/HTTP/Headers/Access-Control-Allow-Headers) response header for OPTIONS (preflight) requests. `X-Hdb-Session` lets a cross-origin page [exchange an identity-provider token for a session](../security/identity-providers.md#browsers-and-sessions).

<VersionBadge version="v5.2.0" /> When CORS is enabled, Harper emits `Vary: Origin` on all responses (including no-origin requests whose `Access-Control-Allow-Origin`-less variant is also origin-dependent), so that shared caches key responses correctly by origin.

## Session Affinity

### `http.sessionAffinity`

<VersionBadge version="v4.1.0" />

Type: `string`

Default: `null`

Routes repeated requests from the same client to the same worker thread. This can improve caching locality and provide fairness in request handling.

Accepted values:

- `ip` — Route by the remote IP address. Use this when Harper is the public-facing server and each client has a distinct IP.
- `<header-name>` — Route by the value of any HTTP header (e.g., `Authorization`). Use this when Harper is behind a proxy where all requests share the same source IP.

```yaml
http:
  sessionAffinity: ip
```

:::caution
If Harper is behind a reverse proxy and you use `ip`, all requests will share the proxy's IP and will be routed to a single thread. Use a header-based value instead.
:::

## mTLS

### `http.mtls`

<VersionBadge version="v4.3.0" />

Type: `boolean | object`

Default: `false`

Enables mutual TLS (mTLS) authentication for HTTP connections. When set to `true`, client certificates are verified against Harper's configured CAs (`tls.certificateAuthority`, or a certificate record marked as an authority). Authenticated connections use the `CN` (common name) from the certificate subject as the Harper username.

```yaml
http:
  mtls: true
```

For granular control, specify an object:

| Property                  | Type              | Default        | Description                                                                                                                                                |
| ------------------------- | ----------------- | -------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `user`                    | string            | (CN from cert) | Authenticate all mTLS connections as this specific user. Set to `null` to skip credential-based authentication (requires combining with `required: true`). |
| `required`                | boolean           | `false`        | Reject any connection that does not provide a valid client certificate.                                                                                    |
| `certificateVerification` | boolean \| object | `false`        | Enable CRL/OCSP certificate revocation checking. See below.                                                                                                |

### `http.mtls.certificateVerification`

<VersionBadge version="v4.7.0" /> (OCSP support)

Type: `boolean | object`

Default: `false`

When mTLS is enabled, Harper can verify the revocation status of client certificates using CRL (Certificate Revocation List) and/or OCSP (Online Certificate Status Protocol). Disabled by default; must be explicitly enabled for environments that require certificate revocation checking.

Set to `true` to enable with all defaults, or configure as an object:

**Global:**

- `failureMode` — `'fail-closed'` (default) | `'fail-open'`. Whether to reject or allow connections when revocation checking fails.

**CRL** (enabled by default when `certificateVerification` is enabled):

- `crl.enabled` — boolean, default `true`
- `crl.timeout` — ms to wait for CRL download, default `10000`
- `crl.cacheTtl` — ms to cache CRL, default `86400000` (24h)
- `crl.gracePeriod` — ms grace period after CRL `nextUpdate`, default `86400000` (24h)
- `crl.failureMode` — CRL-specific failure mode

**OCSP** (enabled by default as CRL fallback):

- `ocsp.enabled` — boolean, default `true`
- `ocsp.timeout` — ms to wait for OCSP response, default `5000`
- `ocsp.cacheTtl` — ms to cache successful responses, default `3600000` (1h)
- `ocsp.errorCacheTtl` — ms to cache errors, default `300000` (5m)
- `ocsp.failureMode` — OCSP-specific failure mode

Harper uses a CRL-first strategy with OCSP fallback. If both fail, the configured `failureMode` is applied.

**Examples:**

```yaml
# Basic mTLS, no revocation checking
http:
  mtls: true

# mTLS with revocation checking (recommended for production)
http:
  mtls:
    certificateVerification: true

# Require mTLS for all connections + revocation checking
http:
  mtls:
    required: true
    certificateVerification: true

# Custom verification settings
http:
  mtls:
    certificateVerification:
      failureMode: fail-closed
      crl:
        timeout: 15000
        cacheTtl: 43200000
      ocsp:
        timeout: 8000
        cacheTtl: 7200000
```

## Logging

HTTP request logging is disabled by default. Enabling the `http.logging` block turns on request logging.

### `http.logging`

<VersionBadge version="v4.6.0" />

Type: `object`

Default: disabled

```yaml
http:
  logging:
    level: info # info = all requests, warn = 4xx+, error = 5xx
    path: ~/hdb/log/http.log
    timing: true # log request timing
    headers: false # log request headers (verbose)
    id: true # assign and log a unique request ID
```

The `level` controls which requests are logged:

- `info` (or more verbose) — All HTTP requests
- `warn` — Requests with status 400 or above
- `error` — Requests with status 500 or above

## Complete Example

```yaml
http:
  port: 9926
  securePort: 9927
  http2: true
  cors: true
  corsAccessList:
    - null
  compressionThreshold: 1200
  headersTimeout: 60000
  keepAliveTimeout: 30000
  timeout: 120000
  maxHeaderSize: 16384
  requestQueueLimit: 20000
  sessionAffinity: null
  mtls: false
  logging:
    level: warn
    path: ~/hdb/log/http.log
    timing: true

# tls is a top-level section — see TLS Configuration
tls:
  certificate: ~/hdb/keys/certificate.pem
  certificateAuthority: ~/hdb/keys/ca.pem
  privateKey: ~/hdb/keys/privateKey.pem
```

## Related

- [HTTP Overview](./overview)
- [HTTP API](./api)
- [TLS Configuration](./tls)
- [Security Overview](../security/overview.md)
- [Configuration Overview](../configuration/overview.md)
