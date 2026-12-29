---
section: Bug Fixes
---

### Sessions Work for Every Request Over HTTP/2

With [`http.http2`](/reference/v5/http/configuration#httphttp2) enabled, a signed-in browser was anonymous in each request it sent without an `Origin`, such as opening a page. Such a request now uses the [session](/reference/v5/security/configuration#enablesessions) of the host it names, as over HTTP/1.1, and `authentication.cookie.domains` applies as well.
