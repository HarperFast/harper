---
section: Bug Fixes
---

### A User Added Again Under a Dropped User's Name Does Not Inherit Its Credentials

After `drop_user`, adding a user with the same name made the dropped user's unexpired operation tokens, login tokens and session cookies authenticate as the new user, with the new user's role. `add_user` now records a `credentials_since` value on the user, every token and session carries the value of the user it was issued to, and Harper refuses one whose value does not match, whatever the clocks of the nodes involved. Tokens and sessions issued by earlier releases are judged by their `iat` claim and by the session's last write. The admin user an install creates carries no `credentials_since`, so adding a node to a cluster does not end the tokens other nodes issued for that user; as a consequence, a node installed with the same admin name after that admin was dropped and added again can restore credentials issued to the original install-created admin. See [harper#1564](https://github.com/HarperFast/harper/issues/1564).
