---
id: configuration
title: MQTT Configuration
sidebar_position: 20
sidebar_label: 'Configuration'
---

<!-- Source: versioned_docs/version-4.7/deployments/configuration.md (mqtt section - primary) -->
<!-- Source: versioned_docs/version-4.7/developers/real-time.md (mqtt configuration example) -->
<!-- Source: release-notes/v4-tucker/4.2.0.md (confirmed mqtt section added to config) -->
<!-- Source: release-notes/v4-tucker/4.3.0.md (confirmed mTLS support added) -->
<!-- Source: release-notes/v4-tucker/4.5.0.md (confirmed default replication port change - note: this is the replication port, not MQTT) -->

The `mqtt` section in `harper-config.yaml` controls Harper's built-in MQTT broker. MQTT is enabled by default.

Harper must be restarted for configuration changes to take effect.

Harper requires `mqtt.network` whenever the `mqtt` section is present (an `HDB_CONFIG` install template may leave it out; install adds it). The example under each option below shows only that option; a full section also carries `network`, as in the minimal example.

## Minimal Example

```yaml
mqtt:
  network:
    port: 1883
    securePort: 8883
  webSocket: true
  requireAuthentication: true
```

## Ports

### `mqtt.network.port`

Type: `integer`

Default: `1883`

The port for plaintext (non-TLS) MQTT connections.

### `mqtt.network.securePort`

Type: `integer`

Default: `8883`

The port for secure MQTT connections (MQTTS). Uses the `tls` configuration for certificates. See [TLS Configuration](../http/tls.md) for certificate setup.

## WebSocket

### `mqtt.webSocket`

Type: `boolean`

Default: `true`

Enables MQTT over WebSockets. When enabled, Harper handles WebSocket connections on the HTTP port (default `9926`) that specify the `mqtt` sub-protocol (`Sec-WebSocket-Protocol: mqtt`). This is required by the MQTT specification and should be set by any conformant MQTT-over-WebSocket client.

```yaml
mqtt:
  webSocket: true
```

## Authentication

### `mqtt.requireAuthentication`

Type: `boolean`

Default: `true`

Controls whether credentials are required to establish an MQTT connection. When `true`, clients must authenticate with either a username/password or a valid mTLS client certificate, except that [`authentication.authorizeLocal`](../security/configuration.md#authorizelocal) permits raw-TCP loopback connections without CONNECT credentials. From v5.4.0, that transport trust uses the built-in [`local` super user](../security/configuration.md#local-request-identity).

When set to `false`, unauthenticated connections are allowed. Unauthenticated clients are still subject to authorization on each publish and subscribe operation — by default, tables and resources do not grant access to unauthenticated users, but this can be configured at the resource level.

```yaml
mqtt:
  requireAuthentication: true
```

## mTLS

### `mqtt.network.mtls`

<VersionBadge version="v4.3.0" />

Type: `boolean | object`

Default: `false`

Enables mutual TLS (mTLS) authentication for MQTT connections. When set to `true`, client certificates are verified against the CA specified in the root `tls.certificateAuthority` section. Authenticated connections use the `CN` (common name) from the client certificate's subject as the Harper username by default.

```yaml
mqtt:
  network:
    mtls: true
```

For granular control, specify an object with the following optional properties:

### `mqtt.network.mtls.user`

Type: `string | null`

Default: Common Name from client certificate

Specifies a fixed username to authenticate all mTLS connections as. When set, any connection that passes certificate verification authenticates as this user regardless of the certificate's CN.

Setting to `null` disables credential-based authentication for mTLS connections. When combined with `required: true`, this enforces that clients must have a valid certificate AND provide separate credential-based authentication.

### `mqtt.network.mtls.required`

Type: `boolean`

Default: `false`

When `true`, every connection to the MQTT ports (`port` and `securePort`) must provide a valid client certificate. Connections without a valid certificate are rejected, which includes every client on the plain `port`, since it cannot present one. MQTT over WebSockets arrives on the HTTP port and follows [`http.mtls`](../http/configuration.md#httpmtls) instead. By default, clients can authenticate with either mTLS or standard username/password credentials.

### `mqtt.network.mtls.certificateAuthority`

Type: `string | null`

Not applied yet ([harper#4497](https://github.com/HarperFast/harper/issues/4497)). Harper accepts this setting, but verifies MQTT client certificates against the same certificate authorities as its other TLS listeners, so it cannot restrict MQTT to a different CA.

### `mqtt.network.mtls.certificateVerification`

Type: `boolean | object | null`

Default: `false`

When mTLS is enabled, Harper can verify the revocation status of client certificates using CRL (Certificate Revocation List) and/or OCSP (Online Certificate Status Protocol). Disabled by default; `null` also disables it.

Set to `true` to enable with all defaults, or configure as an object with the same options as [`http.mtls.certificateVerification`](../http/configuration.md#httpmtlscertificateverification): a global `failureMode` (default `'fail-closed'`), and `crl` and `ocsp`, each a boolean or an object. Timeouts and cache lifetimes belong inside `crl` or `ocsp`. A `timeout` or `cacheTtl` placed directly under `certificateVerification` is invalid: Harper logs a validation error and does not check revocation. Unlike the HTTP options, these have no environment variable or `set_configuration` name of their own; set them in the config file, or pass the whole `mqtt_network_mtls` object.

```yaml
mqtt:
  network:
    mtls:
      required: true
      certificateVerification:
        failureMode: fail-closed
        ocsp:
          timeout: 5000
          cacheTtl: 3600000
```

## mTLS Examples

```yaml
# Require client certificate + standard credentials (combined auth)
mqtt:
  network:
    mtls:
      user: null
      required: true

# Authenticate all mTLS connections as a fixed user
mqtt:
  network:
    mtls:
      user: mqtt-service-account
      required: true

# mTLS optional — clients can use mTLS or credentials
mqtt:
  network:
    mtls: true
```

## Shutdown

### `mqtt.shutdownDisconnectWindow`

<VersionBadge version="v5.5.0" />

Type: `integer` (milliseconds)

Default: `2000`

The time over which a stopping worker spreads its MQTT disconnects. Harper closes the connections at random times across this window, so the clients do not all reconnect at the same moment. A worker with more clients than it can close in that time finishes later. `0` disconnects them without spreading them, as releases before v5.5.0 do.

```yaml
mqtt:
  network:
    port: 1883
    securePort: 8883
  shutdownDisconnectWindow: 15000
threads:
  shutdownTimeout: 26000 # 5 s for last wills + the 15 s window + 6 s for the rest of the shutdown
```

- **When it starts.** The window opens once [last wills](./overview.md#last-will) have been published, or after at most five seconds, less if the shutdown time runs out first. Connections that have not completed a CONNECT are closed when it opens.
- **Stopping Harper.** The window ends at least six seconds before [`threads.shutdownTimeout`](../configuration/options.md#shutting-down-on-a-termination-signal), to leave time for the rest of the shutdown. With the default timeout of 8 seconds, that leaves two seconds for last wills and the window together. If last wills take longer than that, they use part of the six seconds and there is no window: every client is disconnected at once when they finish. For a longer window, raise `threads.shutdownTimeout` as in the example, and your orchestrator's grace period with it. Harper keeps serving HTTP requests until the window ends.
- **Restarting workers.** [`restart_service`](../operations-api/operations.md#restart_service) and a component deploy replace workers in batches, and each batch with MQTT clients takes up to this much longer. The window is also limited by `replication.blobSendDrainTimeout` (10 minutes by default). Where one worker owns the MQTT port (macOS, Windows, Bun), the port is closed until its replacement starts after the window, so a short window or `0` suits those platforms.
- **While it is open.** A client that has not been disconnected yet keeps receiving messages and can publish, unless it has a last will: the will must be its last message, so Harper ignores the ones it sends later and does not acknowledge them.
- **The [`restart`](../operations-api/operations.md#restart) operation** ends the process without a window. The restart that [restores a backup](../backups/operations.md) shuts down as a termination signal does, with one.

## Logging

### `mqtt.logging`

Type: `object`

Default: disabled

Configures logging for MQTT activity. Accepts the standard logging configuration options.

```yaml
mqtt:
  logging:
    path: ~/hdb/log/mqtt.log
    level: warn
    stdStreams: false
```

| Option       | Description                                       |
| ------------ | ------------------------------------------------- |
| `path`       | File path for the MQTT log output.                |
| `root`       | Alternative to `path` — sets the log directory.   |
| `level`      | Log level: `error`, `warn`, `info`, `debug`, etc. |
| `tag`        | Custom tag to prefix log entries.                 |
| `stdStreams` | When `true`, also logs to stdout/stderr.          |

## Complete Example

```yaml
mqtt:
  network:
    port: 1883
    securePort: 8883
    mtls:
      required: false
      certificateVerification:
        failureMode: fail-open
        ocsp:
          timeout: 5000
          cacheTtl: 3600000
  webSocket: true
  requireAuthentication: true
  logging:
    level: warn
    path: ~/hdb/log/mqtt.log

# TLS is a top-level section, shared with HTTP
tls:
  certificate: ~/hdb/keys/certificate.pem
  certificateAuthority: ~/hdb/keys/ca.pem
  privateKey: ~/hdb/keys/privateKey.pem
```

## Related

- [MQTT Overview](./overview)
- [TLS Configuration](../http/tls.md)
- [Security Overview](../security/overview.md)
- [Configuration Overview](../configuration/overview.md)
