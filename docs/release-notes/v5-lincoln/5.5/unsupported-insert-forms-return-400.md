---
section: SQL
---

### INSERT Forms Harper Does Not Run Return a 400 Error

Harper runs only `INSERT INTO table (columns) VALUES (…)`. `INSERT … SELECT`, `INSERT … SET`, `INSERT … DEFAULT VALUES` and an `INSERT … VALUES` with no column list now return a 400 error that names the form. Under the default `auto` engine, a super user's request with one of these forms used to get no response at all; under `sql.engine: legacy` it returned a 500 error.
