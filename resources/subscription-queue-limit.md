# Subscriber queue limit — Design notes

`subscriptions.maxQueuedEvents`: how many events a table subscription may hold for a consumer that is not taking them.

**Read this when:** touching `IterableEventQueue.send`/`getNextMessage`/`limitQueued`, the replay IIFE or `subscriptionListener` in `Table.ts`, or a transport's handling of `SubscriptionOverflowError`.

Index of every design note: [DESIGN.md](../DESIGN.md).

---

## A subscriber's queue is limited from go-live

Past the limit a subscription closes with `SubscriptionOverflowError`; no event is dropped from a subscription that stays open, and no writer waits. **Replay sends are never counted**: a record's history goes out unpaced (up to `MAX_PREVIOUS_COUNT_SCAN` versions plus late transactions), and counting it would close a resuming subscription on every reconnect, since its position cannot pass what it never received. `limitQueued` arms the limit after the pending drain. From then the queue may grow N past the lowest the consumer has taken it to (`getNextMessage` lowers `queueCeiling` to N plus what remains), starting from the handed-off backlog less the lag the replay already counted: a consumer is closed once it falls N behind, and one working through a backlog faster than events arrive never is. Counting from go-live instead would close it once N events arrived behind its backlog.

During a replay, live events wait in `pendingRealTimeQueue`, filtered on arrival as live events are (the drain filters again, since it can refresh an event to the current record). **Each one counts, net of the replay events the reader took** (`replaySent` less what is queued), so the array exceeds the limit only by what the reader has already taken: a reader that keeps pace finishes however long its replay runs, and one that falls behind the write rate is closed, whether or not the replay is waiting on it. A hard limit on the array's length would instead close a reader that keeps pace with a long snapshot of a busy table on every attempt.

A close's final message is sent after the queue is emptied, so `sendTrackingLate` does not prune late holds then: a durable MQTT session's position must stay below a discarded late commit. `UNLIMITED_QUEUE` exempts an in-process consumer that subscribes once and cannot resubscribe (`sourcedFrom`). Tests: `subscriptionQueueLimit.test.js`, `IterableEventQueue.test.js`, `durableSessionResume.test.js`, `subscriptionOverflowTransports.test.js`.
