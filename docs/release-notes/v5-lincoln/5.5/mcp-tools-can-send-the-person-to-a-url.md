---
section: 'MCP'
---

### MCP Tools Can Send the Person to a URL

A custom application MCP tool (`mcpTools`) that cannot finish until the person does something in a browser, such as approving a price, adding a payment method or signing in elsewhere, can now throw `UrlElicitationRequiredError` (exported from `harper`) with one or more links. A client that declared URL-mode elicitation at `initialize` gets the MCP `-32042` error, shows the person each URL, asks before opening it, and lets them retry the call; any other client gets an `isError` result carrying the same links, so the model can show them. It works on a [stateless](/reference/v5/mcp/configuration#mcpapplicationstateless) endpoint too, where Harper keeps no client capabilities and sends the result unless the new [`mcp.application.urlElicitation`](/reference/v5/mcp/configuration#mcpapplicationurlelicitation) is set to `error`. Harper validates each link: an absolute `https` URL (`http` only for a loopback host) with no credentials. See [Asking the person to open a URL](/reference/v5/mcp/tools-and-resources#asking-the-person-to-open-a-url) ([harper#4678](https://github.com/HarperFast/harper/issues/4678)).
