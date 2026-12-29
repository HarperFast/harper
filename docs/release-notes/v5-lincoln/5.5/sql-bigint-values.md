---
section: 'SQL'
---

### BigInt Values in Conditions, Sorting and Grouping

On the new engine, a `BigInt` value is now compared, sorted and grouped as the number of the same value, at full precision. Under the default `auto` engine, a statement that [falls back](/reference/v5/operations-api/sql#the-fallback-contract) to the legacy engine keeps the legacy results. Before, a condition on a `BigInt` attribute that no index answered compared it as text: with only `category` indexed, `DELETE FROM t WHERE category = 'a' AND balance < 50` deleted the records holding `100n` and `-100n` and kept the one holding `9n`, and `balance = 100` matched nothing. `ORDER BY` on an unindexed `BigInt` attribute sorted as text, `MIN` and `MAX` could return the wrong one of two values that differ only beyond 2^53, and `DISTINCT`, `GROUP BY`, `MODE` and a join on an unindexed `BigInt` attribute failed with an error. On an indexed `BigInt` attribute, a bound that is not an integer (`balance < 9.5`, `balance = '1e2'`) was rejected with a 400 error and is now compared by value when another indexed condition drives the statement, and a `BigInt` now joins an indexed `Int`, `Long` or `Float` column. An `IN` list of one string on an indexed attribute (`WHERE name IN ('x')`) failed with an error, and now selects its rows. See [BigInt Values](/reference/v5/operations-api/sql#bigint-values).

**Upgrade impact:** if you ran `UPDATE` or `DELETE` statements that combine a condition on an indexed attribute with a comparison on an unindexed `BigInt` attribute, check the affected records.
