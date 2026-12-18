---
section: 'REST'
---

### WebSocket Close Reasons for Unexpected Errors

When a REST WebSocket resource fails with an error that was not written for the client, the connection now closes with a reason made of the error's class name and the text of its HTTP status (`Internal Server Error` when it has none), and the error's message goes to the log. Before, the reason carried the message, which could name a file path or other server detail. A `ClientError`, or any error that sets `expose: true`, keeps its message. A subscription that fails after it started sending now closes with a failure code and reason too, where before the error was sent as an ordinary message. See [closed connections](/reference/v5/rest/websockets#closed-connections).
