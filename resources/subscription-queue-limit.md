# Subscriber queue limit — Design notes

`subscriptions.maxQueuedEvents`: how many events a table subscription may hold for a consumer that is not taking them.

**Read this when:** touching `IterableEventQueue.send`/`getNextMessage`/`limitQueued`, the replay IIFE or `subscriptionListener` in `Table.ts`, or a transport's handling of `SubscriptionOverflowError`.

Index of every design note: [DESIGN.md](../DESIGN.md).

---

## A subscriber's queue is limited from go-live

Past the limit a subscription closes with `SubscriptionOverflowError`; no event is dropped from a subscription that stays open, and no writer waits. **Replay sends are never counted**: a record's history goes out unpaced (up to `MAX_PREVIOUS_COUNT_SCAN` versions plus late transactions), and counting it would close a resuming subscription on every reconnect, since its position cannot pass what it never received. `limitQueued` arms the limit after the pending drain, with what is then queued as an allowance that `getNextMessage` decays, so the limit applies to what is queued after go-live.

During a replay, live events wait in `pendingRealTimeQueue`. **They count only while the replay waits for the reader** (`drainWaiters`), net of what the reader took (`replaySent` less what is queued): a reader that keeps pace finishes however long its replay runs, and one that falls behind the write rate is closed. Rows a filter rejects count too, since filters run only when the pending events are sent; the cost is that such a subscriber can learn that writes it cannot see arrived. Arrivals while the replay scans without waiting are bounded by the scan, not by the limit.

A close's final message is sent after the queue is emptied, so `sendTrackingLate` does not prune late holds then: a durable MQTT session's position must stay below a discarded late commit. `UNLIMITED_QUEUE` exempts an in-process consumer that subscribes once and cannot resubscribe (`sourcedFrom`). Tests: `subscriptionQueueLimit.test.js`, `IterableEventQueue.test.js`, `durableSessionResume.test.js`, `subscriptionOverflowTransports.test.js`.
