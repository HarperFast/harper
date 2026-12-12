---
section: 'Configuration'
---

### The uWS HTTP Server Uses Less Memory for Uploads and Checks Headers as Node Does

With `HARPER_UWS_HTTP` or `HARPER_UWS_UDS` set:

- A request without a body that gets a complete (not streamed) response takes about 30% less server CPU with many requests in flight, and 13 to 16% less with one, because the request and the response each cross into the native layer once.
- An upload into a handler that reads it slowly no longer piles up in memory: the server stops reading from the client until the handler catches up, as the Node HTTP server does. Once the handler is streaming its response, the upload is limited only by the request body size limit. An upload held this way for longer than `http.timeout` closes the connection. A request body the handler never started reading is discarded once the response is sent.
- A response header name or value the Node HTTP server would refuse, or a status code outside 100-999, is answered with a 500 instead of being sent. Header characters from 0x80 to 0xFF are sent as single bytes, as Node sends them.
- A WebSocket message sent to a client that has fallen behind is queued until 16 MiB is waiting on the connection, instead of being dropped once 64 KiB is waiting. A send made after that fails and the connection closes, so a client never misses a message on a connection that stays open.
