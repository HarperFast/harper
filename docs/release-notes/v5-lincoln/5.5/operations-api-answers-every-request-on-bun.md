---
section: Operations API
---

### Refresh Tokens and Refused Requests on Bun

Under Bun, `refresh_operation_token` with the refresh token in the `Authorization` header never finished, and a request without credentials got `Maximum call stack size exceeded` instead of `Must login`. The operations API now answers both as it does on Node. It also uses the client's own address to decide whether [`authentication.authorizeLocal`](/reference/v5/security/configuration#which-loopback-requests-are-covered) applies.
