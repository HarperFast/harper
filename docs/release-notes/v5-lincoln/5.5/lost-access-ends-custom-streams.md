---
section: 'Security'
---

### Losing Access Ends Every Kind of Custom Stream

When a user is dropped or loses access, or a token expires, Harper ends that client's live subscriptions. A stream that a component's own `subscribe()` or `connect()` returned could keep delivering after that if it was not a Harper subscription: an async generator, another async iterable, a web `ReadableStream` or a Node.js stream. Harper now stops sending from all of them over MQTT, WebSocket, Server-Sent Events and MCP, even while a generator is still waiting for its next value. A message already read from the stream may still be sent. Subscriptions to tables already ended and are unchanged. A resource that overrides the static `subscribe()` or `connect()` does its own authorization, and its streams are still not ended.

A Node.js stream is now always destroyed when its client goes away. Harper no longer calls its `end()`, so a component that cleaned up there should do so in `destroy` or on `close`. See [`subscribe`](/reference/v5/resources/resource-api#subscribesubscriptionrequest-subscriptionrequest-context-promisesubscription).
