---
section: 'Security'
---

### WAF Rules Match Encoded Paths, Queries and IPv4-Mapped Addresses Alike

A WAF query condition now also matches a parameter's twice-decoded name and value, as path rules already did, so a payload encoded twice, such as `%2527` for `'`, matches a rule in a query as it does in a path. All of a rule's query conditions must hold in the same decoded form. A request with well-formed escapes still matches every existing query rule it matched before. A malformed escape such as `%ZZ` no longer keeps the rest of a path or query value encoded, and escaped bytes that are not valid UTF-8, such as `%C0%AF`, decode to U+FFFD, so a rule written against such raw text no longer matches it. A rule written with an IPv4-mapped IPv6 address, such as `::ffff:203.0.113.9`, or a mapped prefix of `/96` or longer, now matches the IPv4 clients it names; shorter IPv6 prefixes such as `::/0` still match only native IPv6 clients ([harper#4870](https://github.com/HarperFast/harper/issues/4870), [harper#4869](https://github.com/HarperFast/harper/issues/4869)).

The `WAF blocked`, `WAF rule match (log)` and `WAF would block` log entries now write a method, path or client address that contains whitespace, a quote, a backslash or a control character as a JSON string, so a request whose path decodes to a line break cannot add a line to the log ([harper#4879](https://github.com/HarperFast/harper/issues/4879)).

`add_waf_rule` now refuses a rule that uses a reserved feature the WAF does not enforce, with a `400` error naming the feature: a `challenge`, `serve` or `drop` action, `match.ja4`, `match.ja4h`, `match.model`, `match.agent`, `rateLimit`, or the `requestBody` phase. `alter_waf_rule` refuses the same, except a patch that only disables a rule stored with one before. Such a rule was previously stored and reported as added, then left out of matching. `list_waf_rules` marks a stored rule of that kind, including one written by a node still on an earlier version, with a `deferred` array of reasons. See [Reserved features](/reference/v5/web-application-firewall/overview#reserved-features) ([harper#4867](https://github.com/HarperFast/harper/issues/4867)).
