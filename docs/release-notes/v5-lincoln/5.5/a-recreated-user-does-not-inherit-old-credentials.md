---
section: Bug Fixes
---

### A User Added Again Under a Dropped User's Name Does Not Inherit Its Credentials

After `drop_user`, adding a user with the same name made the dropped user's unexpired operation tokens, login tokens and session cookies authenticate as the new user, with the new user's role. Harper now refuses a token or session issued before the user record it resolves to was created. Tokens record when they were issued to the millisecond, so a user dropped and added again within the same second is covered too; tokens and sessions issued by earlier releases are judged by their `iat` claim and by the session's last write. See [harper#1564](https://github.com/HarperFast/harper/issues/1564).
