---
section: 'MCP'
---

### Binary Attributes Travel as Base64 in the Generated MCP Tools

The generated application tools now do what their schemas have always said for `Bytes`, `[Bytes]` and `Blob` attributes: the value is base64 text. `create_*`, `update_*` and `patch_*` decode it into the bytes before writing, and refuse a string that is not standard padded base64 with an `isError` result naming the attribute, writing nothing. `get_*` and `search_*` return those values as base64, so MCP SDK clients no longer reject a `get_*` result with `-32602` (structured content does not match the tool's output schema). One result carries at most 1 MiB of Blob content; a larger one is an `isError` result that says how to leave the Blob out. Before, a write stored the base64 text itself as the bytes, so a `Bytes` or `Blob` value written through MCP before this release reads back encoded a second time; during a rolling upgrade, send binary writes to upgraded nodes. A primary key typed `Bytes` is now advertised as a plain string, which is how Harper stores it. See [Binary attributes](/reference/v5/mcp/tools-and-resources#binary-attributes).
