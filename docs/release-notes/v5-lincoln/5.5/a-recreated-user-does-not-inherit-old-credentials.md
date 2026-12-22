---
section: Bug Fixes
---

### A User Added Again Under a Dropped User's Name Does Not Inherit Its Credentials

After `drop_user`, adding a user with the same name made the dropped user's unexpired operation tokens, login tokens and session cookies authenticate as the new user, with the new user's role. `add_user` now records when it ran as the user's `credentials_since`, and Harper refuses a token or session issued before it. Tokens record when they were issued to the millisecond, so a user dropped and added again within the same second is covered too; tokens and sessions issued by earlier releases are judged by their `iat` claim and by the session's last write. The admin user an install creates carries no `credentials_since`, so adding a node to a cluster does not end the tokens other nodes issued for that user; as a consequence, a node installed with the same admin name after that admin was dropped and added again can restore the earlier admin's credentials. See [harper#1564](https://github.com/HarperFast/harper/issues/1564).
