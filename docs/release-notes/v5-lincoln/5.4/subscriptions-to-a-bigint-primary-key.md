---
section: 'Subscriptions'
---

### Subscriptions to a Table With a `BigInt` Primary Key

Subscriptions to one record of a table whose primary key is declared `BigInt` did not work for most keys. On RocksDB, an event stream, a durable MQTT session and `subscribe({ id, reportProgress: true })` failed with a 500 error, `Cannot serialize BigInt to JSON`. On both storage engines, a subscription to a key that a 64-bit float holds exactly (every key up to 2^53 in magnitude, and larger ones such as 2^64) received the current record and then no further events, and a replay from `Last-Event-ID` or `startTime` returned nothing. These subscriptions now deliver every event.

A collection subscription on such a table used to give `event.id` as a JavaScript number for those keys, so JSON output wrote a large one in exponent form (2^70 as `1.1805916207174113e+21`), and as a BigInt for the rest. `event.id` is now a BigInt for every event of a table with a `BigInt` primary key, as are the ids in `getHistory()` and `getHistoryOfRecord()`, which also returned no entries for those keys. A listener that compared `event.id` with a number needs a BigInt instead (`event.id === 100n`). JSON and CBOR output write the id as an exact integer. A serializer that cannot write a BigInt record of such a table cannot write its events either: JSON with `serialization.bigInt: false`, and MessagePack for a key below -2^63 or at or above 2^64. A delete event, which carries no record, used to get through those and now ends the stream with an error as a put does. See [`subscribe()`](/reference/v5/resources/resource-api) and [Large integers](/reference/v5/database/schema#large-integers-long-vs-bigint).
