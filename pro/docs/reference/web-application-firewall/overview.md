---
id: overview
title: Web Application Firewall
sidebar_position: 10
sidebar_label: 'Overview'
---

# Web Application Firewall

<VersionBadge version="v5.2.0" />

The Harper Web Application Firewall (WAF) filters HTTP requests before authentication and application routing. Rules can match client IP addresses, HTTP methods, paths, headers, and query parameters, then block the request, log the match, or contribute to a shared risk score.

WAF rules are stored in the replicated `system.hdb_waf_rules` table and managed through dedicated Operations API operations. Harper compiles the rules into an immutable in-memory matcher on each worker. Rule changes trigger a debounced recompile and an atomic matcher swap, so updates take effect without restarting Harper. A node that joins or rejoins through a full copy recompiles when the copy completes; until then it may enforce the rules it had before the copy, or some of the copied ones.

:::info Harper Pro
The WAF is available in Harper Pro.
:::

## Request coverage

The WAF middleware runs before authentication on Harper's worker HTTP surfaces. This includes HTTP applications and REST traffic handled by the worker ports.

The WAF does not filter the main-thread Operations API port. Protect that administrative surface with authentication, role permissions, TLS, and network access controls such as a [source allowlist](../operations-api/operations.md#network-access).

The client IP used for matching is the request's socket peer address. In the standard Symphony-over-Unix-domain-socket topology, Harper recovers the original client IP from the PROXY protocol. The WAF does not trust `X-Forwarded-For`.

## Rule evaluation

A request matches a rule only when all conditions present in its `match` object succeed:

- Values within `match.ip` and `match.method` are alternatives; any value can match.
- Multiple `headers` or `query` entries must all match.
- If `path` contains more than one of `exact`, `prefix`, and `regex`, all specified path conditions must match.
- Header names are case-insensitive. Header values and query parameter names and values are case-sensitive.
- An IPv4-mapped IPv6 address, such as `::ffff:203.0.113.9`, is the IPv4 address it maps, in a rule and in a client address alike. So does a prefix of `/96` or longer inside `::ffff:0:0/96`; a shorter IPv6 prefix, such as `::/0`, matches only native IPv6 clients. <VersionBadge type="changed" version="v5.5.0" />

The v5.2 rule language supports positive matches only; it does not have a negation operator.

Matched rules are evaluated from lowest `priority` number to highest. The first explicit `block` action or score total that reaches the configured threshold determines the block. Matching `log` rules are still logged even when another rule blocks the request.

### Decoding and path normalization

<VersionBadge type="changed" version="v5.5.0" />

Harper percent-decodes request paths up to two times, so a value encoded twice to evade a rule, such as `%2527` for `'`, reaches a path rule decoded. Authored `path.exact` and `path.prefix` literals are decoded the same way; a path `regex` runs against the decoded path.

A query condition matches a parameter either as its once-decoded name and value, which is what an application reads, or as its twice-decoded name and value, so `%2527` also reaches a query rule as `'`. All of a rule's query conditions must hold in the same form. Query `name` and `value` literals, including `regex` values, are compared as written.

A `%` that is not followed by two hexadecimal digits stays as it is, and the escapes around it are still decoded. Escaped bytes that are not valid UTF-8 decode to U+FFFD. Header values are not decoded.

Harper normalizes both request paths and authored `path.exact` and `path.prefix` values before matching. Normalization:

- Percent-decodes the path as described above
- Resolves `.` and `..` path segments
- Collapses duplicate slashes
- Preserves case and meaningful trailing slashes

This prevents common encoding and traversal variants from bypassing a literal path rule. A `path.regex` expression runs against the normalized request path.

:::tip Prefix boundaries
`path.prefix` performs a string-prefix match. A prefix of `/admin` also matches `/administrator`. Use `/admin/`, an exact rule, or a regex when a path-segment boundary matters.
:::

### String operators

Header and query conditions support these operators:

| Operator   | Behavior                                                         |
| ---------- | ---------------------------------------------------------------- |
| `equals`   | The complete value must equal `value`.                           |
| `contains` | The value must contain `value`.                                  |
| `prefix`   | The value must start with `value`.                               |
| `regex`    | The value must match the RE2-compatible expression in `value`.   |
| `exists`   | The named header or query parameter must be present; no `value`. |

Regexes use RE2 to guarantee linear-time evaluation. Backreferences and lookaround are not supported; Harper rejects rules containing them.

## Actions

| Action  | Behavior                                                                                                                   |
| ------- | -------------------------------------------------------------------------------------------------------------------------- |
| `block` | Stops request processing and returns the rule's `blockStatus`, or `403` by default. The response does not expose rule IDs. |
| `log`   | Allows the request and writes a rate-limited WAF match entry to the Harper log.                                            |
| `score` | Adds the rule's `score` to the request total. Harper blocks with `403` when the total reaches `scoreThreshold`.            |

The schema also reserves `challenge`, `serve`, and `drop` actions for future versions. `add_waf_rule` and `alter_waf_rule` refuse a rule that uses one of them. See [Reserved features](#reserved-features).

### Match log entries

`WAF blocked`, `WAF rule match (log)`, and `WAF would block` entries name the request's method, normalized path, and client address. A value that contains whitespace, a quote, a backslash, or a control character is written as a JSON string, so a request cannot add a line to the log or pose as other fields of its entry. <VersionBadge type="changed" version="v5.5.0" />

## Monitor and shadow modes

Use monitor mode to observe how a rule set would behave before enabling enforcement:

1. Set the global mode to `monitor`.
2. Add or update rules.
3. Review `WAF would block` and `WAF rule match (log)` entries in the Harper log.
4. Set the global mode to `enforce`.

In `monitor` mode, all `block` and `score` rules behave as shadow rules. They emit would-block logs but never reject a request. `log` rules continue to log normally.

Set `shadow: true` on an individual rule for the same behavior while the global mode remains `enforce`.

The global `off` mode is a pass-through kill switch. Rules remain stored but are not evaluated.

See [WAF Operations](./operations.md#set_waf_mode) for changing the global mode without a restart.

## Node activation

The optional `activation` object supports staged or canary deployment:

- `nodes` matches the node name.
- `regions` matches [`waf.region`](./configuration.md#wafregion).
- `tags` matches when the node has at least one listed [`waf.nodeTags`](./configuration.md#wafnodetags) value.

When multiple selector types are present, the node must satisfy all of them. A rule that is not armed on a node is omitted from that node's matcher.

## Failure behavior

The WAF is designed to preserve availability:

- If initial rule compilation fails, the affected worker passes traffic through and retries with exponential backoff.
- If a later recompile fails, the worker keeps its previous matcher.
- If request evaluation throws an internal error, Harper allows the request and writes a rate-limited error log.
- Malformed rules are skipped and logged.
- A stored rule that uses a reserved feature, written before v5.5 or by a node that has not been upgraded, is deferred in full rather than partially enforced, and `list_waf_rules` lists the reasons in its `deferred` field.

Use defense in depth for critical exposure: upstream network controls, TLS, authentication, and Harper role permissions remain necessary even when WAF rules are active.

## Reserved features

The rule schema reserves several fields for future versions:

- `match.ja4`, `match.ja4h`, `match.model`, and `match.agent`
- `rateLimit`
- `challenge`, `serve`, and `drop` actions
- the `requestBody` phase

`add_waf_rule` and `alter_waf_rule` refuse a rule that uses any of these, with a `400` error that names the feature. A rule stored by an earlier version, or by a node still running one, is listed with `deferred` reasons by `list_waf_rules`; `alter_waf_rule` can disable it with a patch of `enabled: false` alone; any other patch must remove every reserved feature. <VersionBadge type="changed" version="v5.5.0" /> In earlier versions such a rule was stored and then deferred in full.

The `scope` and `provenance` fields are metadata only. They are stored and validated but do not affect matching. In particular, `scope` does not restrict a rule; use `activation` for node-level rollout.

## Related

- [WAF Configuration](./configuration.md)
- [WAF Operations and Rule Schema](./operations.md)
- [Logging](../logging/overview.md)
- [Operations API](../operations-api/overview.md)
