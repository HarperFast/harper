---
section: 'Upgrade Notes'
---

### MessagePack Requests With Shared References Are Refused

Harper's built-in decoder now refuses a MessagePack request that refers to one value from several places, or to a value from inside itself, and nothing from it is stored ([harper#5727](https://github.com/HarperFast/harper/issues/5727)). HTTP requests get a `400`, a WebSocket connection closes with code `1007`, and an MQTT client gets a DISCONNECT. Before, Harper stored a full copy for each reference, so a small request could store a record too large to load. msgpackr writes such references only with its `structuredClone` option, so a client that sets it should turn it off or send each value in full.

A request body that cannot be decoded, malformed JSON included, now gets a `400` on the application port instead of a `500`. See [Request Bodies Harper Refuses](/reference/v5/rest/content-types#request-bodies-harper-refuses).
