---
section: 'Security'
---

### WAF Rules Match Encoded Paths, Queries and IPv4-Mapped Addresses Alike

The WAF now decodes query parameter names and values up to two times, as it already decoded paths, so a payload encoded twice, such as `%2527` for `'`, matches a rule in a query as it does in a path. Query `name` and `value` literals in a rule are decoded the same way, and a malformed escape such as `%ZZ` no longer keeps the rest of a path or query value encoded. Check existing query rules that contain `%`: an `equals`, `contains` or `prefix` literal written as `%41` now means `A` and matches more requests, and a query `regex` that matches a `%` escape, such as `^%41$`, no longer matches a value encoded once; write it against the decoded value instead. A rule written with an IPv4-mapped IPv6 address, such as `::ffff:203.0.113.9`, now matches the IPv4 client it names, and an IPv6 prefix that contains every mapped address, such as `::/0`, now matches IPv4 clients too.

The `WAF blocked`, `WAF rule match (log)` and `WAF would block` log entries now write a method, path or client address that contains whitespace, a quote, a backslash or a control character as a JSON string, so a request whose path decodes to a line break cannot add a line to the log.

`add_waf_rule` now refuses a rule that uses a reserved feature the WAF does not enforce, with a `400` error naming the feature: a `challenge`, `serve` or `drop` action, `match.ja4`, `match.ja4h`, `match.model`, `match.agent`, `rateLimit`, or the `requestBody` phase. `alter_waf_rule` refuses a patch that adds one. Such a rule was previously stored and reported as added, then left out of matching. `list_waf_rules` marks a stored rule of that kind with a `deferred` array of reasons, and such a rule can still be disabled or otherwise patched. See [Reserved features](/reference/v5/web-application-firewall/overview#reserved-features) ([harper#4879](https://github.com/HarperFast/harper/issues/4879), [harper#4870](https://github.com/HarperFast/harper/issues/4870), [harper#4869](https://github.com/HarperFast/harper/issues/4869), [harper#4867](https://github.com/HarperFast/harper/issues/4867)).
