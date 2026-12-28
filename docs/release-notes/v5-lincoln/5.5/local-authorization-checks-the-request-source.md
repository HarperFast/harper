---
section: Security
---

### Local Authorization Checks Where a Request Came From

[`authentication.authorizeLocal`](/reference/v5/security/configuration#which-loopback-requests-are-covered), which dev-mode installs turn on, now authorizes an HTTP or WebSocket request from a loopback address only when its `Host`, `Origin` and `Sec-Fetch-Site` headers are consistent with it being sent from the same machine. `curl`, scripts, Local Studio and a frontend dev server on another `localhost` port keep working without credentials. A request that reaches a local Harper through a custom host name, `0.0.0.0`, `host.docker.internal` or a tunnel that keeps its public host name, or that a page on another site sends in any other way than by a followed link, now needs credentials. A same-host proxy or tunnel can still make remote clients look local, so turn the setting off behind one. Harper logs a warning naming the header that ruled the request out.

If an application uses `@harperfast/vite` with HMR, update the plugin as well, because its dev server makes this check itself.
