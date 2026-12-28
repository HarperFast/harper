---
section: Security
---

### External identity providers and row access

Harper can trust JSON Web Tokens from an external identity provider such as Auth0, Okta or Microsoft Entra ID. Register the provider with [`add_identity_provider`](/reference/v5/security/identity-providers): its issuer, audience, signing algorithms and a mapping from its roles to Harper roles. A request carrying one of its tokens is then authenticated as a user built from the token, with no Harper user record. MQTT clients send the token as the CONNECT password, and a browser can exchange it for a session cookie for WebSocket and Server-Sent Events connections. These users cannot use the operations API. The default `http.corsAccessControlAllowHeaders` now includes `X-Hdb-Session`, so a cross-origin page can make that exchange.

The new [`@rowAccess`](/reference/v5/database/schema#rowaccess) table directive limits such a user to the rows that match conditions written in the REST query grammar, such as `ownerId==$user.id`, across queries, gets, writes and subscriptions. Such a user cannot write to a table populated from a source. Changing the rules ends such a user's open subscriptions with a `RowAccessRulesChangedError`, which tells the client to read its rows again.
