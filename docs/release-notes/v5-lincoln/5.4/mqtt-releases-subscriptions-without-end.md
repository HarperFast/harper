---
section: 'Subscriptions'
---

An MQTT client can unsubscribe from, resubscribe to, or disconnect from a topic whose resource `subscribe()` returns an async generator or the default stream from `super.subscribe()`. These used to fail with an `end is not a function` error, and a disconnect left the session's other subscriptions open. Harper now releases each subscription by its `end()`, its iterator's `return()`, or its `close()`, and one that fails no longer stops the rest. See [`subscribe`](/reference/v5/resources/resource-api#subscribesubscriptionrequest-subscriptionrequest-context-promisesubscription).
