---
section: Upgrade Notes
---

### A Session Needs an Active User Record for Its Name

A session cookie now identifies a user only while an active user record has the name stored in `session.user`. In earlier versions a session whose `user` named no record still set `context.user` to that username, with no role. Such a request is now anonymous and its `context.session` is empty. That is the intent for a dropped user, but it also applies to an application that stores a name of its own in `session.user`, for example with `context.session.update({ user: 'someone@example.com' })`. Such an application must return its users from a [`server.getUser`](/reference/v5/http/api#servergetuserusername) override, whose users Harper keeps accepting without a user record. See [Operation tokens and session cookies require an active user](#operation-tokens-and-session-cookies-require-an-active-user).
