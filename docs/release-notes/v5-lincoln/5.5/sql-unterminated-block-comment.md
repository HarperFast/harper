---
section: SQL
---

### Unclosed and Ambiguous SQL Block Comments Are Refused

A `sql` operation whose `/*` comment has no closing `*/` now returns a 400 error, `Unterminated block comment: a /* has no closing */`, and runs nothing. Before, comment removal also cut the last two characters left in front of the `/*` (spaces included, earlier comments not), and the shortened statement could still run, on every SQL engine: `DELETE FROM dev.dog WHERE id = 123/*old` deleted record `1` and returned 200.

A `/*/` that starts a comment is refused the same way, with `Ambiguous block comment: write /*/ as /**/ for an empty comment, or /* / to start one`. Harper read `/*/` as a whole comment, while other databases read it as the start of one, so the same text meant different statements: Harper ran `WHERE id = 1 /*/ OR id = 2 /* note */` with the `OR id = 2`, which MySQL treats as part of a comment and PostgreSQL rejects as an unclosed one.

A comment that closes, `/*` inside a string, a quoted name or a `--` comment, and a `/*/` inside an open comment (its `*/` closes that comment) work as before.

**Upgrade impact:** a statement with an unclosed `/*`, or with a `/*/` that starts a comment, now always fails, where before it could run. If you sent `UPDATE`, `DELETE` or `INSERT` statements like that, check the records they changed: each one that succeeded ran with the last two characters before an unclosed `/*` removed, or with the text after `/*/` as part of the statement.
