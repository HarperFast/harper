---
section: 'Security'
---

### Losing Access Ends Every Kind of Custom Stream

When a user is dropped or loses access, or a token expires, Harper ends that client's live subscriptions. A stream that a component's own `subscribe()` or `connect()` returned could keep delivering after that if it was not a Harper subscription: an async generator, another async iterable, a web `ReadableStream` or a Node.js stream. Harper now stops sending from all of them over MQTT, WebSocket, Server-Sent Events and MCP, even while a generator is still waiting for its next value. Subscriptions to tables already ended and are unchanged.

Harper also releases these streams more consistently. A Node.js stream is now destroyed when its client goes away, rather than ended. No component needs to change. See [`subscribe`](/reference/v5/resources/resource-api#subscribesubscriptionrequest-subscriptionrequest-context-promisesubscription).
