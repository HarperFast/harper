---
section: SQL
---

### INSERT Forms Harper Does Not Run Return a 400 Error

Harper runs only `INSERT INTO table (columns) VALUES (…)`. These forms now return a 400 error that names the form: `INSERT … SELECT`, `INSERT … SET`, `INSERT … DEFAULT VALUES`, an `INSERT … VALUES` with no column list, and a `VALUES` row written as an object. Under the default `auto` engine, a super user's request with one of these forms and no column list used to get no response at all; the others, and every form under `sql.engine: legacy`, returned a 500 error.
