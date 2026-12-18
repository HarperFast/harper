---
section: 'Configuration'
---

### uWS WebSocket `close()` Validates Close Codes and Reasons

With `HARPER_UWS_HTTP` or `HARPER_UWS_UDS` set, `ws.close(code, reason)` now validates its arguments before sending a close frame, matching the Node `ws` backend:

- Reserved or unassigned RFC 6455 close status codes (outside 1000-1014 excluding 1004-1006, and 3000-4999) and non-integer or `null` codes throw `TypeError`.
- Close reasons longer than 123 UTF-8 bytes throw `RangeError` instead of being silently truncated.
- Close reasons that are neither a `string` nor a `Uint8Array` throw `TypeError`.
- Any validation or native encoding failure leaves the socket open and usable instead of marking it closed while still connected.
