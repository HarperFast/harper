---
section: 'Security'
---

### Plugins Can Verify Client Certificates and Read Authentication Decisions

A protocol plugin listening through `server.socket` can now check a client certificate's revocation status with `verifyCertificate`, exported from `harper`, which applies the same CRL and OCSP settings as Harper's own HTTP and MQTT listeners. Middleware and routes can read what authentication decided about a request it did not reject itself, through the read-only `request.deferredCredentialRejection` and `request.authenticationRejectedInPlace` records, and the credential-rejection tag on an error is now `error.credentialRejection`. See [Verifying client certificates](/reference/v5/http/api#verifying-client-certificates) and [Authentication records](/reference/v5/http/api#authentication-records) ([harper#2715](https://github.com/HarperFast/harper/issues/2715)).
