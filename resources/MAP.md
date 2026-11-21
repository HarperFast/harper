# resources/ — map

Read [DESIGN.md](DESIGN.md) before changing code it names. List symbols with `npm run outline -- <file>` or LSP. For sections, `grep -n '#section:' resources/Table.ts`.

## Files

- `Resource.ts` — base class: static protocol entry points wrapped in `transactional()`, instance methods that subclasses override
- `Table.ts` — `makeTable()` builds each table's `TableResource` class: reads, writes, search, subscribe, validation, residency
- `DatabaseTransaction.ts`, `LMDBTransaction.ts` — engine transactions: staging, commit and retry, the timeout monitor, read snapshots
- `transaction.ts` — `transaction()` scopes and `contextStorage`
- `databases.ts` — catalog, table declarations, index backfill, close/drop, `prepareLmdbCompaction`
- `RecordEncoder.ts`, `asBinary.ts` — record metadata encoding, `entryMap`, `RecordObject`
- `PrimaryRocksDatabase.ts`, `RocksIndexStore.ts` — RocksDB primary and index stores
- `RocksTransactionLogStore.ts`, `auditStore.ts` — per-origin transaction logs; audit records and floor, log purge bounds, generation, snapshot join
- `replayLogs.ts`, `replayLogsGuards.ts` — crash replay of the transaction logs
- `transactionBroadcast.ts`, `IterableEventQueue.ts` — commit notification fan-out; subscription queues, `limitQueued`
- `subscriptionCheckpoint.ts`, `originClosedFloor.ts` — per-origin subscription checkpoints; the certified local log floor
- `transactionLogAbortMarkers.ts` — the process-latched abort-marker and write-intent settings (`latchAbortMarkers`, `latchWriteIntents`)
- `search.ts` — FIQL parsing, condition planning and estimation, index scans, joins
- `blob.ts` — file-backed blobs: saving, compression, cleanup, reclamation
- `tracked.ts`, `crdt.ts` — tracked-instance changes (`mergeUpdateChanges` composes pending patches); CRDT operations and history reconstruction
- `historyReader.ts` — bounded per-call audit-frame snapshots and incremental history images; the subscription replay's carrying reader
- `Resources.ts`, `RequestTarget.ts`, `jsResource.ts` — the path registry and routes; the parsed request target; registering component exports
- `ResourceInterface.ts` — shared types (`Context`, request body parts)
- `resolveBody.ts`, `staticResourceDispatch.ts`, `ErrorResource.ts`, `login.ts` — body resolution, the false-mode dispatch marker, the error resource, the login endpoint
- `defineTable.ts`, `defineResource.ts`, `jsonSchemaTypes.ts`, `openApi.ts`, `graphql.ts` — code-first tables, request contracts, the JSON Schema IR, OpenAPI output, GraphQL schema compilation
- `residencyPolicy.ts`, `residencyMaps.ts`, `residencyConversion.ts`, `shardingCompleteness.ts`, `databaseLiveGuard.ts` — sharding policy, the slot map, conversion, the owner baseline, live holds
- `nodeIdMapping.ts` — node name ↔ short id
- `recordLock.ts`, `recordLockCoordinator.ts` — record locks; see [record-locks.md](record-locks.md)
- `derivedIndexes.ts`, `derivedIndexRegistry.ts`, `derivedIndexRuntime.ts` — derived indexes: attachment, registration, committed-log delivery; see [indexes/DESIGN.md](indexes/DESIGN.md)
- `fullTextSchema.ts`, `fullTextSchemaLifecycle.ts` — full-text declarations and their persisted state; see [FULL_TEXT.md](FULL_TEXT.md)
- `branchDatabase.ts`, `databaseDropPreparation.ts` — per-application database branches; cross-thread drop preparation
- `longLivedTransactions.ts`, `replicatedApplyFailure.ts` — long-held handle reports; apply-failure listeners
- `loadEnv.ts`, `secretDecryptor.ts` — `.env` loading and `enc:v1:` decryption
- `dataLoader.ts`, `roles.ts` — component data files and role definitions
- `readOnlyMode.ts`, `typeParity.ts`, `registrationDeprecated.ts` — the read-only flag, exact type equality, deprecated registration info
- `analytics/`, `indexes/`, `models/`, `scheduler/` — telemetry, HNSW and full-text indexes, the model facade, the cluster scheduler (each has its own DESIGN.md)

## Where is it

- request authorization → `transactional()` in Resource.ts; `allowRead`/`allowUpdate`/`allowCreate`/`allowDelete` in Table.ts
- restricted replacements and implicit key grants → `getTablePermissions`, `allowTableUpdate`, `restrictedReplacement` in Table.ts; see [permission invariants](../security/DESIGN.md#resource-attribute-permissions)
- versioning, write conflicts, out-of-order merge → `_writeUpdate` in Table.ts
- instance ordering, retries and conditional queues → `update`, `#queueAfterStaging`, `#restoreUpdate`, `#saveOperation` in Table.ts
- delete, invalidate, relocate, publish → `_writeDelete`, `_writeInvalidate`, `_writeRelocate`, `_writePublish` in Table.ts
- index choice and condition order → `executeConditions`, `estimateCondition`, `searchByIndex` in search.ts
- FIQL parsing → `parseBlock` in search.ts
- response shape (select) → `transformEntryForSelect` in Table.ts; `transformForSelect` in Resource.ts
- selects answered from index entries alone → `coveredSelectAttribute` in Table.ts; `coverIndexEntries` in search.ts
- sorting → `transformToOrderedSelect` in Table.ts; whether the lead already supplies the order → `scansInAttributeOrder` in search.ts
- record TTL and eviction → `setTTLExpiration`, `_adoptCatalogExpiration`, `evict`, `scheduleCleanup` in Table.ts; `armTableCleanupScans` in databases.ts
- cache miss to source → `getFromSource` in Table.ts
- subscriptions and replay → `subscribe`, `eventFromAudit` in Table.ts; `addSubscription` in transactionBroadcast.ts; `ReplayReader` in historyReader.ts
- resuming a subscription from a position in each log → `LOG_CURSORS` in subscriptionCheckpoint.ts; `logPositions` in transactionBroadcast.ts; `tailKey`, `predecessorKey` in RocksTransactionLogStore.ts
- history listings and full audit replay → `getHistory`, `getHistoryOfRecord`, `eventFromAudit` in Table.ts; `HistoryReader`, `HistoryMemo` in historyReader.ts; `getRecordAtTime` in crdt.ts
- replication apply loop → `sourcedFrom` in Table.ts
- the per-request transaction → `txnForContext` in Table.ts; `transaction()` in transaction.ts
- transaction timeouts and long-held handles → `startMonitoringTxns` in DatabaseTransaction.ts; longLivedTransactions.ts
- conflict retry cap, deadline, aborting a logged commit → `noteRetryBoundary`, `mustRetryLoggedCommit` in DatabaseTransaction.ts
- residency, stubs, replicas → `getResidency`, `_storeReplica`, `runCleanup` in Table.ts; residencyMaps.ts
- table create, schema change, drop → `table()`, `runIndexing` in databases.ts; `dropTable`, `updatedAttributes` in Table.ts
- when a `@computed` index rebuilds (re-declare, late resolver) → `declareTable`, `requestComputedIndexRepair` in databases.ts
- relationships → the resolvers built in `updatedAttributes`; `_prepareRelationshipSelection` and `_readDenial` in Table.ts
- relationship conditions and `rel[...]` groups → `filterByType`, `searchRelatedGroup` in search.ts; `_prepareQueryConditions` in Table.ts
- URL path to resource → `getMatch`, `matchParamRoute` in Resources.ts
- record flags → `INVALIDATED`, `REPLICA` in Table.ts; `VERSION_REUSED`, `FULL_WRITE_HEAD`, `NULL_RECORD` in RecordEncoder.ts
- audit floor and retention → auditStore.ts; see [audit-retention.md](audit-retention.md)
- opting a query out of a read snapshot → `useReadTxn` in Table.ts; `getReadTxn` in DatabaseTransaction.ts
- application row filtering → `eventFilter` in ResourceInterface.ts; `search`, `subscribe` in Table.ts
- a transport shaping the default subscription → `PREPARE_DEFAULT_SUBSCRIPTION` in Resource.ts
- matching expired rows in SQL UPDATE/DELETE → `transformEntryForSelect` in Table.ts
- filters during a vector search → `composeRecordFilter`, `planCandidateKeys` in search.ts; see [indexes/DESIGN.md](indexes/DESIGN.md)
- a vector sort by text → `embedSortTexts`, `#searchAfterEmbedding` in Table.ts; `embedQueryTexts` in models/embedHook.ts
- a vector threshold that filters rather than leads → `vectorDistanceFilter` in search.ts; `thresholdFilter` in indexes/HierarchicalNavigableSmallWorld.ts
- HNSW connectivity after a delete → `repairSeveredNeighbors` in indexes/HierarchicalNavigableSmallWorld.ts
- `/metrics` → `scrapeMetrics`, `describeAnalytics` in analytics/write.ts; series in analytics/metrics.ts; units in analytics/declarations.ts
- tests → `unitTests/resources/`
