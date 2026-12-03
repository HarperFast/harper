---
section: 'MCP'
---

### MCP Negotiates Protocol Version 2025-11-25

Harper's MCP server now negotiates MCP `2025-11-25` and prefers it: a client that asks for it, or for a version Harper does not know, gets `2025-11-25`, and `MCP-Protocol-Version: 2025-11-25` is accepted on later requests and on a stateless endpoint. Clients that ask for `2025-06-18` or `2025-03-26` keep that version. Before, a `2025-11-25` client such as the current MCP SDK was answered with `2025-06-18`.

A tool's server-to-client requests now follow the 2025-11-25 capability rules for every client: an elicitation is sent only in a mode the client declared (`elicitation: {}` means form mode only), and a sampling request with `tools` only to a client that declared `sampling.tools`. Any other request to a client that declared the capability rejects with `-32602` instead of reaching it. A session opened before the upgrade keeps form-only elicitation and sampling without tools until its client initializes again. See [Server-to-client requests](/reference/v5/mcp/tools-and-resources#server-to-client-requests) ([harper#5188](https://github.com/HarperFast/harper/issues/5188)).

SSE event ids on the GET notification stream are now unique within a session, as 2025-11-25 requires: each id is `<stream>-<n>`, so a new stream, or one on another worker, no longer reuses ids from `1`. A `Last-Event-ID` replays only frames of the stream it names; an unrecognized one replays nothing instead of the whole buffer. See [Resuming a dropped stream](/reference/v5/mcp/subscriptions#resuming-a-dropped-stream).

A request whose `Origin` the MCP profile's CORS allow-list refuses now gets `403` before authentication runs, as 2025-11-25 requires. Before, it got `401` instead when its credential was refused, or when it sent none to an operations mount or an application mount with `authentication.required`. See [Origin validation](/reference/v5/mcp/configuration#security-origin-validation).
