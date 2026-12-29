---
section: 'Pull Request Previews'
---

### Seed files stay in the application's database branch

The [Data Loader](/reference/v5/database/data-loader#target-database) now creates tables, inserts rows and updates seeds in the application's branch of a database. Previously, a preview could change the base tables and their seed hashes. Databases the application does not branch still receive seed data directly.

This fix does not repair rows or hashes that earlier previews changed. Existing branches lack a copy of the original seed hashes, so the loader preserves untracked rows. To start from the current base data and hashes, drop and redeploy the preview only if you can discard its branch changes.
