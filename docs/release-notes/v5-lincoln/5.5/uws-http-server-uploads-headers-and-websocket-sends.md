---
section: 'Configuration'
---

### The uWS HTTP Server Uses Less Memory for Uploads and Checks Headers as Node Does

On the uWS HTTP server (`HARPER_UWS_HTTP`, and the [Unix domain sockets](/reference/v5/http/configuration#httpdomainsocketserver) it now serves by default):

- An upload into a handler that reads it slowly no longer piles up in memory: the server stops reading from the client until the handler catches up, as the Node HTTP server does. An upload held this way for longer than `http.timeout` closes the connection (on the Unix domain sockets, `http.timeout` counts from the request's start, as on the Node HTTP server). A request body the handler never started reading is discarded once the response is sent.
- A streamed response, such as an event stream, that goes quiet after a burst is no longer closed 8 to 12 seconds later, and a client that stops reading a response is now disconnected after 8 to 12 seconds instead of holding the connection open.
- A response with a `Connection: close` header now closes the connection after it is sent, and a request whose `Connection` header lists `close` among other options is treated as asking to close.
- A response to a HEAD request, or with status 204 or 304, no longer gets `Content-Length: 0`, and a body a handler returns with a 204 or 304 is no longer sent. A `Content-Length` header the handler sets is kept, as the Node HTTP server keeps it.
- A response header name or value the Node HTTP server would refuse, or a status code outside 100-999, is answered with a 500 instead of being sent. Header characters from 0x80 to 0xFF are sent as single bytes, as Node sends them.
- When a worker shuts down, a request in flight gets the same few seconds to finish as on the Node HTTP server instead of being cut off, and its connection closes after the response. A request that arrives on an idle connection meanwhile is answered with 408 and the connection closed, and WebSocket clients are sent a 1001 (going away) close, as on the Node HTTP server, though one that is behind in reading may see the connection drop instead. Unlike the Node HTTP server, which waits up to 5 seconds, the uWS server does not wait for a large response a slow client is still receiving once its handler has finished, so the worker's exit can cut off the end of that response.
- A WebSocket message sent to a client that has fallen behind is queued until 16 MiB is waiting on the connection, instead of being dropped once 64 KiB is waiting. A send made after that fails and the connection closes, so a client never misses a message on a connection that stays open.
