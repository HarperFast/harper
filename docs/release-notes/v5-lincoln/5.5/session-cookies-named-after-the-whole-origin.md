---
section: Upgrade Notes
---

### Browsers Sign In Once More After the Upgrade

A [session](/reference/v5/security/configuration#enablesessions) cookie is now named after the full host and port of the page that signed in, such as `app.example.com-hdb-session` or `localhost%3A9925-hdb-session`, so every host and port has a name of its own. Harper no longer accepts cookies with the earlier names.

- Everyone who is signed in through a browser, Studio included, signs in once more. Data that an application keeps in the session with `request.session.update()` starts empty, also for visitors who never signed in. Only a host of plain letters and digits without a port, such as `http://localhost`, keeps its cookie name and its sessions.
- The earlier cookies stay in the browser, and nodes that still run an earlier release, or are rolled back to one, go on using them. Except on a host that keeps its cookie name, signing in or out on a node with one release therefore has no effect on nodes with the other, so upgrade the nodes close together.
- A request with `Origin: null` and without `Sec-Fetch-Site: same-origin`, for example from a local HTML file, a sandboxed frame or some forms, can no longer use a session, because it does not say which site it comes from. Signing in, signing out and `request.session.update()` fail for it with status `403`. Use `await` for these calls, or the handler answers as if they had worked. The [configuration reference](/reference/v5/security/configuration#enablesessions) lists where such requests come from and what to do instead.
- Code that builds the cookie's name itself has to follow. The name is `encodeURIComponent()` of the host and port, with `_` written as `%5F`, then `-hdb-session`.
- Code that finds the cookie by its `hdb-session` ending still works on a response's `Set-Cookie`. A request's `Cookie` header can hold the earlier cookie as well, so compare the whole name there.
- `@harperfast/vite` finds the cookie under either name. Update the plugin to a release after 1.1.7 as well, so that its dev server also uses only the session of the page's own host and port.
