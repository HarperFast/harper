---
id: overview
title: MQTT
sidebar_position: 10
sidebar_label: 'Overview'
---

<!-- Source: versioned_docs/version-4.7/developers/real-time.md (primary) -->
<!-- Source: release-notes/v4-tucker/4.2.0.md (confirmed MQTT introduction, QoS 0/1, durable sessions) -->
<!-- Source: release-notes/v4-tucker/4.3.0.md (confirmed mTLS, single-level wildcards, retain handling, CRDT) -->
<!-- Source: release-notes/v4-tucker/4.5.0.md (confirmed improved message delivery, blob support) -->

<VersionBadge version="v4.2.0" />

Harper includes a built-in MQTT broker that provides real-time pub/sub messaging deeply integrated with the database. Unlike a generic MQTT broker, Harper's MQTT implementation connects topics directly to database records — publishing to a topic writes to the database, and subscribing to a topic delivers live updates for the corresponding record.

## How Topics Map to Database Records

MQTT topics in Harper follow the same path convention as REST endpoints. If you define a table or resource with an endpoint path of `my-resource`, the corresponding MQTT topic namespace is `my-resource`.

A topic of `my-resource/some-id` corresponds to the record with id `some-id` in the `my-resource` table (or custom resource). This means:

- **Subscribing** to `my-resource/some-id` delivers notification messages whenever that record is updated or deleted.
- The **current value** of the record is treated as the retained message for that topic. On subscription, the subscriber immediately receives the current record as the initial retained message — no separate GET request needed.
- **Publishing** with the `retain` flag set replaces the record in the database (equivalent to a PUT operation).
- **Publishing without** the `retain` flag delivers the message to current subscribers without writing to the database.

Defining a table that creates a topic can be as simple as adding a table with no attributes to your [schema.graphql](../database/schema.md) in a Harper application:

```graphql
type MyTopic @table @export
```

## Protocol Support

Harper supports MQTT versions **v3.1.1** and **v5**, with standard publish/subscribe capabilities.

### Topics and Wildcards

Harper supports multi-level topics for both publishing and subscribing:

- **Multi-level wildcard (`#`)** — Subscribe to `my-resource/#` to receive notifications for all records in that resource, including nested paths (`my-resource/some-id`, `my-resource/nested/id`).
- **Single-level wildcard (`+`)** — Added in v4.3.0. Subscribe to `my-resource/+/status` to match any single path segment. <VersionBadge type="changed" version="v5.5.0" /> `my-resource/plant/+/+/#` matches `my-resource/plant/a/b` and every record under it, but not `my-resource/plant/a`, which earlier versions also matched.

### QoS Levels

- **QoS 0** — At most once delivery (fire and forget).
- **QoS 1** — At least once delivery (acknowledged delivery).
- **QoS 2** — Harper can perform the QoS 2 conversation but does not guarantee exactly-once delivery.

### Sessions

- **Clean sessions** — Subscriptions and queued messages are discarded on disconnect.
- **Durable sessions** — Subscriptions and queued messages are persisted across reconnects. See [Durable Sessions](#durable-sessions) below.

### Durable Sessions

<VersionBadge type="changed" version="v5.4.0" />

A durable session retains a client's subscription list and any unacknowledged messages across disconnects. When the client reconnects with the same client ID, Harper catches up subscribed topics from retained audit history, picking up from where it left off.

Durable sessions in Harper are persisted as records in the `hdb_durable_session` system table, indexed by client ID. The session record holds the list of subscriptions (topic + QoS) and, per topic, the position in the transaction log from which a reconnect catches up. Because durable sessions are records rather than in-memory state, an abandoned session sits idle with no runtime cost until the client reconnects or the record is deleted.

**Establishing a durable session** — Connect with a stable client ID and `cleanSession: false` (MQTT v3.1.1) or `cleanStart: false` (MQTT v5):

```javascript
// MQTT v5 with the `mqtt` npm package
mqtt.connect('mqtts://harper.example.com:8883', {
	clientId: 'sensor-42',
	clean: false, // request a durable session
	protocolVersion: 5,
	properties: {
		sessionExpiryInterval: 86400, // keep session for 24h after disconnect
	},
});
```

**Catch-up on reconnect** — When the client reconnects, Harper replays missed messages on subscribed topics by reading retained audit history. For this to work, audit logging must be enabled on the tables backing the subscribed topics. See [Transaction Logging](../database/transaction.md) and [`logging.auditLog`](../logging/configuration.md#loggingauditlog). Catch-up applies to QoS 1 and 2 subscriptions. A QoS 0 subscription is kept with the session and resumes live, without the messages published while the client was away.

**When a session can no longer catch up** — As of v5.4.0, Harper checks each subscription's saved position against the database's history before replaying from it. When audit retention has since removed history the replay would need, Harper resets the session instead of replaying only part of what was missed:

- **At connect** — If the check fails at connect time, Harper deletes the session record and answers `CONNACK` with `sessionPresent: false`. Resubscribe when you see it.
- **After `CONNACK`** — If the problem is found after `CONNACK`, Harper deletes the session and closes the connection, sending an MQTT v5 client `DISCONNECT` with reason code `0x83` first. The next connect gets `sessionPresent: false`.
- **Record and wildcard subscriptions** — A subscription to a single record resumes as long as that record's history back to the saved position is still retained, even when retention has removed other history. A wildcard subscription resumes as long as the database-wide log still covers its position.

A position saved before the database was restored or copied, or saved on another cluster node, cannot be checked against this database's history. Harper resumes those subscriptions best-effort instead of resetting the session: it replays from the saved position without the check, as earlier versions did, and once the subscription has caught up, the positions it saves are checked again on later reconnects. A restore ends a connected session's subscriptions, so the connection closes with `0x83` and the client resumes the same session when it reconnects. Because a restore leaves no event in the history, a resumed client is not told that state was rolled back.

Harper keeps a quiet topic's position current while the client is connected, and again when it disconnects, so a subscription that receives nothing is not reset merely because other tables' retention advanced. A position only moves past a message once that message, and every other message from the same transaction, has been acknowledged; an out-of-order acknowledgement can mean some messages are delivered again after a reconnect. A client that sends SUBSCRIBE again for a topic its session already holds, as many clients do on every connect, continues from the saved position, so resubscribing loses nothing. A new connection with the same client ID on the same Harper thread takes the session over, and the older connection is closed (MQTT v5 reason code `0x8E`); a clean-start connect closes it the same way. These checks apply to RocksDB databases; LMDB sessions catch up as before.

<VersionBadge type="changed" version="v5.3.0" />

Durable subscriptions with QoS 1 or 2 explicitly include superseded record versions during both live delivery and reconnect catch-up. This preserves delivery of intermediate retained publications (`retain: true`), even though ordinary table subscriptions now default to current-state delivery. Non-retained publications remain independent messages. Catch-up is limited by audit-log retention. See [Superseded record updates](../resources/resource-api.md#superseded-record-updates).

**Session expiry** — In MQTT v5, the `sessionExpiryInterval` property on `CONNECT` controls how long the session is retained after the client disconnects. With `sessionExpiryInterval: 0` (or a clean session connect), Harper deletes the session record at disconnect. Connecting with the same client ID and `clean: true` also explicitly deletes any existing durable session.

**Distributed durable sessions** — Harper does not currently maintain a single logical durable session across multiple cluster nodes; a durable session record lives on the node where it was created. Clients that may reconnect to different nodes (e.g., behind a load balancer with round-robin DNS) should use sticky routing or terminate on a fixed node.

### When a Subscriber Falls Behind

<VersionBadge version="v5.4.4" />

When one of a connection's subscriptions falls more than [`subscriptions.maxQueuedEvents`](../configuration/options.md#subscriptions) messages behind, because the client is not reading or acknowledging them, or reads more slowly than the topic is written, Harper closes the whole connection: MQTT has no way to tell a client that one of its subscriptions ended. An MQTT 5 client is first sent `DISCONNECT` with reason code `0x97` (Quota exceeded), and a reason string unless it asked for no problem information or its maximum packet size leaves no room for one; an MQTT 3.1.1 connection is closed. A connection whose client does not read the `DISCONNECT` is dropped ten seconds later. Other connections are unaffected. A topic with a single-level wildcard before its last level (`sensors/+/alarm`) counts only the changes it matches. On a resource that overrides `subscribe()`, and on every resource before v5.5.0, such a topic is matched as its messages are sent, so every change under its first wildcard's prefix counts toward the limit, including ones the pattern then skips. A durable session keeps its saved position, so when the client reconnects with the same client ID it receives every message after the last one it acknowledged. A subscription still receiving its retained messages resumes from where it subscribed, so the retained messages it had not yet received are not sent again, as after any dropped connection. A clean session's subscriptions end with the connection, so the messages that were waiting are not delivered. See [When a Subscriber Falls Behind](../rest/server-sent-events.md#when-a-subscriber-falls-behind).

### Last Will

<VersionBadge version="v4.3.0" />

Harper supports the MQTT Last Will and Testament feature. If a client disconnects unexpectedly, the broker publishes the configured will message on its behalf. At CONNECT, Harper saves the will in the node-local `hdb_session_will` system table.

As of v5.4.0, each connection's will is kept separately, so a connection that closes after a newer one with the same client ID has connected publishes only its own will. When the newer connection takes a durable session over, the older connection is closed and publishes its will then, as MQTT v5 specifies.

During a graceful stop or restart, Harper publishes connected clients' wills before it closes their sockets. It honors a Will Delay Interval that fits within the shutdown window and starts publication immediately for a longer delay. Harper waits up to five seconds for the publications and for every configured replication peer to confirm them, subject to the remaining shutdown time. If fewer peers hold the topic's records, Harper waits for those peers instead. If this wait times out, Harper logs a warning and closes the connections. If the will committed locally, a peer can receive it after the client has reconnected. During a whole-process stop, a will that has not finished by the deadline keeps its row for crash recovery. During a worker restart, Harper removes that worker’s unpublished wills at the deadline because the replacement worker shares the same process.

A worker that has started this shutdown stops accepting new MQTT connections on its TCP and TLS ports. During a restart on Linux under Node.js, another worker accepts them. Where one worker owns the port (macOS, Windows, Bun), or during a stop, the connection is refused, so clients should reconnect after a refusal. A TCP connection accepted just before the shutdown began whose CONNECT arrives before the worker closes its connections gets a CONNACK with reason code 0x88 (server unavailable; return code 3 for MQTT 3.1.1); otherwise it is closed without a reply. A new MQTT-over-WebSocket connection that reaches a stopping worker is closed with WebSocket code 1001 (going away).

After a process crash, a node with configured replication peers discards leftover wills and logs how many it discarded. This protects clients that have reconnected to another node. A device that went offline when its node crashed can consequently go offline without a will. A standalone node recovers a previous process's wills after components load. A client that reconnects before its old will is recovered cancels it, including when the new connection has no will. Connections in the running process keep their own wills.

Existing will rows without a process identifier, including older rows keyed only by client ID, follow the same crash-recovery rules on upgrade.

## Content Negotiation

Harper handles structured data natively. Messages can be published and received in any supported structured format — JSON, CBOR, or MessagePack — and Harper stores and delivers them as structured objects. Different clients can independently choose their preferred format: one client may publish in JSON while another subscribes and receives in CBOR.

## Event Type

<VersionBadge version="v5.5.0" />

A message Harper delivers to an MQTT v5 subscriber carries a `type` [user property](https://docs.oasis-open.org/mqtt/mqtt/v5.0/os/mqtt-v5.0-os.html#_Toc3901116) naming the event that produced it, except in the cases listed below the example. The values are the same as the `type` field of [server-sent events](../rest/server-sent-events.md) and [WebSocket](../rest/websockets.md) messages:

| `type`    | Delivered for                                                                                      |
| --------- | -------------------------------------------------------------------------------------------------- |
| `put`     | The record's current value, on subscribe and after a write (a PATCH included) that leaves a record |
| `delete`  | A deleted record; for a table record the payload is `null`                                         |
| `message` | A publish without the `retain` flag                                                                |
| `patch`   | A partial update, from a custom resource that yields `patch` events                                |

A subscriber can therefore tell a deleted record from a record whose value is `null`, and a record write from a published message, though the payloads are the same as before. With the `mqtt` npm package, read it from the packet:

```javascript
client.on('message', (topic, payload, packet) => {
	switch (packet.properties?.userProperties?.type) {
		case 'put': // the whole record
			replaceLocalCopy(topic, JSON.parse(payload));
			break;
		case 'patch': // only the changed properties
			mergeIntoLocalCopy(topic, JSON.parse(payload));
			break;
		case 'delete':
			removeLocalCopy(topic);
			break;
		case 'message': // a published message; the record is unchanged
			handleMessage(topic, JSON.parse(payload));
			break;
		default: // no type: a null payload may be a delete or a null value
			refetchRecord(topic);
	}
});
```

Harper sets `type` itself and does not forward user properties a publisher sends. A message carries no `type` when a custom resource yields an event without one, when the property would take the message over the Maximum Packet Size the client declared in its `CONNECT` or over MQTT's 256 MiB packet limit, or when the node the client is connected to runs a version before v5.5.0. MQTT v3.1.1 has no user properties, so v3.1.1 subscribers receive the same bytes as before.

## Ordering and Distributed Delivery

Harper is designed for distributed, low-latency message delivery. Messages are delivered to subscribers immediately on arrival — Harper does not delay delivery to coordinate consensus across nodes.

The messages one connection publishes to a topic are committed, and delivered to subscribers on the node that received them, in the order the client sent them, as MQTT 5 requires, whether or not the client waits for each acknowledgement before sending the next. Harper starts each publish to a topic once the same connection's previous publish to that topic has been committed or has failed; a failed publish is skipped, not retried. A slow publish therefore delays that connection's later messages to the same topic, but not its messages to other topics or other connections' messages. Topics are compared as exact strings, and messages to different topics, or from different connections, have no order relative to each other. If a durable session's connection ends while messages are still waiting their turn, a QoS 2 message that has not started, and any message to its topic behind it, is not published by the closed connection: the client sends the QoS 2 and QoS 1 messages again when it resumes the session, and they are published then, while a QoS 0 message behind it is dropped. A client that never resumes the session has no acknowledgement for those messages, and they are not delivered. A will is published when the connection ends without a DISCONNECT, so it can arrive before messages the client sends again after resuming. The rules below for retained messages still apply: an ordinary subscription skips a superseded retained value.

In a distributed cluster, messages may arrive out of order due to network topology. The behavior depends on whether the message is retained or non-retained:

- **Retained messages** (published with `retain: true`, or written via PUT/upsert) maintain eventual consistency across the cluster. Harper keeps the message with the latest timestamp as the winning record state. Ordinary subscriptions skip superseded updates. Durable QoS 1/2 subscriptions include superseded versions, so their delivered history can include older updates even though the stored record converges to the most recent state.
- **Non-retained messages** are always delivered to local subscribers when received, even if they arrive out of order. Every message is delivered, prioritizing completeness over strict ordering.

**Non-retained messages** are suited for applications like chat where every message must be delivered. **Retained messages** are suited for sensor readings or state updates where only the latest value matters.

## Authentication

MQTT connections support these authentication methods:

- **Credential-based** — Standard MQTT username/password in the CONNECT packet.
- **Identity-provider token** — Added in v5.5.0. A JSON Web Token from a trusted [external identity provider](../security/identity-providers.md#mqtt) as the CONNECT password, with any user name. The connection is closed when the token expires.
- **mTLS** — Added in v4.3.0. Mutual TLS authentication using client certificates. The `CN` (common name) from the client certificate subject is used as the Harper username by default.

On raw-TCP loopback connections, [`authentication.authorizeLocal`](../security/configuration.md#authorizelocal) also permits access without CONNECT credentials, even when `requireAuthentication` is `true`. From v5.4.0, these locally trusted connections run as the built-in [`local` super user](../security/configuration.md#local-request-identity).

Authentication is otherwise required by default (`requireAuthentication: true`). See [MQTT Configuration](./configuration) for details on disabling authentication or configuring mTLS options.

The first packet on a connection must be `CONNECT`, and a connection sends it once. Harper closes a connection that sends any other packet first, or a second `CONNECT`, without a reply and without processing the rest of what it sent.

<VersionBadge type="changed" version="v5.5.0" /> Harper closes the connection after it refuses a `CONNECT` (a `CONNACK` with a failure code), and reads nothing sent behind that `CONNECT`. It also closes a connection that sends more than 4 MiB without completing its `CONNECT` packet, or that sends more than 1,024 packets or 4 MiB behind its `CONNECT` before Harper has answered it.

A client should wait for the `CONNACK` before sending anything else. When the `CONNECT` carries a user name and password, Harper closes a connection that sends another packet while it is still checking them.

## Server Events API

JavaScript components can listen for MQTT connection events via `server.mqtt.events`:

```javascript
server.mqtt.events.on('connected', (session, socket) => {
	console.log('client connected with id', session.clientId);
});
```

Available events:

| Event          | Description                                          |
| -------------- | ---------------------------------------------------- |
| `connection`   | Client establishes a TCP or WebSocket connection     |
| `connected`    | Client completes MQTT handshake and is authenticated |
| `auth-failed`  | Client fails to authenticate                         |
| `disconnected` | Client disconnects                                   |

## Feature Support Matrix

| Feature                                       | Support                                                                     |
| --------------------------------------------- | --------------------------------------------------------------------------- |
| MQTT v3.1.1 connections                       | ✅                                                                          |
| MQTT v5 connections                           | ✅                                                                          |
| Secure MQTTS (TLS)                            | ✅                                                                          |
| MQTT over WebSockets                          | ✅                                                                          |
| Authentication via username/password          | ✅                                                                          |
| Authentication via mTLS                       | ✅ (added v4.3.0)                                                           |
| Publish                                       | ✅                                                                          |
| Subscribe                                     | ✅                                                                          |
| Multi-level wildcard (`#`)                    | ✅                                                                          |
| Single-level wildcard (`+`)                   | ✅ (added v4.3.0)                                                           |
| QoS 0                                         | ✅                                                                          |
| QoS 1                                         | ✅                                                                          |
| QoS 2                                         | Not fully supported — conversation supported, not guaranteed                |
| Keep-Alive monitoring                         | ✅                                                                          |
| Clean session                                 | ✅                                                                          |
| Durable session                               | ✅                                                                          |
| Distributed durable session                   | Not supported                                                               |
| Last Will                                     | ✅                                                                          |
| MQTT V5 Subscribe retain handling             | ✅ (added v4.3.0)                                                           |
| MQTT V5 User properties                       | `type` on delivered messages (added v5.5.0); not forwarded                  |
| MQTT V5 Will properties                       | Will Delay Interval during graceful shutdown                                |
| MQTT V5 Connection properties                 | Not supported                                                               |
| MQTT V5 Connection acknowledgement properties | Not supported                                                               |
| MQTT V5 Publish properties                    | Delivered messages carry `type`; a publisher's properties are not forwarded |
| MQTT V5 Subscribe properties (general)        | Not supported                                                               |
| MQTT V5 Ack properties                        | Not supported                                                               |
| MQTT V5 AUTH command                          | Not supported                                                               |
| MQTT V5 Shared subscriptions                  | Not supported                                                               |

## Related

- [MQTT Configuration](./configuration)
- [HTTP Overview](../http/overview.md)
- [Security Overview](../security/overview.md)
- [Database Schema](../database/schema.md)
- [REST Overview](../rest/overview.md)
