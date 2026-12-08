---
section: 'Licensing'
---

### Usage Licenses Record Usage

Reads, writes, real-time messages and CPU time were not being added to the active usage license, so the `used*` counts returned by `get_usage_licenses` did not change. They are now recorded once per analytics aggregation period (a minute by default). When a license block reaches one of its limits, usage moves on to the next block.

A server with no active usage license sends an `X-License-Info` header that says so on HTTP responses. Worker threads did not send it. Each worker now checks when it starts and then once a minute, so the header leaves application and REST responses within a minute of installing a license. The main thread, which answers the Operations API, updates its header each time it records usage. Headers configured in `http.securityHeaders` stay in place when the license state changes.

When `license.region` is not configured, a license for any region, or for none, is used. The default `null` was being matched as a region, which skipped licenses that have no `region`.
