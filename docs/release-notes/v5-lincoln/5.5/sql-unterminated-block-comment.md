---
section: SQL
---

### Unterminated SQL Block Comments Are Refused

A `sql` operation whose `/*` comment has no closing `*/` now returns a 400 error, `Unterminated block comment: a /* has no closing */`, and runs nothing. Before, comment removal also cut the two characters in front of the `/*`, and the shortened statement ran on every SQL engine: `DELETE FROM dev.dog WHERE id = 123/*old` deleted record `1` and returned 200. A comment that closes, and `/*` inside a string, a quoted name or a `--` comment, work as before.

A block comment now ends at the first `*/` after its `/*`. Before, `/*/` was a whole comment, so text after it that the writer meant to comment out ran: `WHERE id = 1 /*/ OR id = 2 /* note */` matched `id = 2` too. Now `/*/ OR id = 2 /* note */` is one comment, and a `/*/` with no later `*/` is refused.

**Upgrade impact:** a statement ending in an unclosed `/*` now fails instead of running. If you sent `UPDATE`, `DELETE` or `INSERT` statements like that, check the records they changed: each ran with the two characters before the `/*` removed.
