---
section: Storage
---

### A Blob Can Be Saved Again Under an Equal Composite or Binary Key

Saving a record again with the same `Blob` under a composite (array) or binary primary key failed with `Cannot use the same blob in two different records`, because each read of such a key produces a new value. Keys are now compared by value within a table, so the record saves; a blob is still refused under a different key, or under an equal key in another table or database.
