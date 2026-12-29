import {
	fullTextComparatorMode,
	validateFullTextScoringOptions,
} from '../../resources/indexes/fullTextQueryProtocol.ts';
import searchValidator from '../../validation/searchValidator.ts';
import { isRecordId } from '../../validation/deleteValidator.ts';
import { randomUUID } from 'node:crypto';
import { threadId } from 'node:worker_threads';
import {
	handleHDBError,
	ClientError,
	ServerError,
	DatabaseClosingError,
	DatabaseShardingHeldError,
	hdbErrors,
} from '../../utility/errors/hdbError.ts';
import {
	table,
	getDatabases,
	assertDatabaseResidencyAvailable,
	database,
	databaseDropPreparationTargets,
	dropDatabase,
	type Table,
	throwIfUnloadedDatabaseHeldByRestore,
} from '../../resources/databases.ts';
import {
	claimDatabaseDropPreparations,
	releaseDatabaseDropPreparations,
} from '../../resources/databaseDropPreparation.ts';
import insertUpdateValidate from './bridgeUtility/insertUpdateValidate.ts';
import SearchObject from '../SearchObject.ts';
import {
	OPERATIONS_ENUM,
	VALUE_SEARCH_COMPARATORS,
	VALUE_SEARCH_COMPARATORS_REVERSE_LOOKUP,
	READ_AUDIT_LOG_SEARCH_TYPES_ENUM,
	REPLICATED_FROM,
} from '../../utility/hdbTerms.ts';
import * as signalling from '../../utility/signalling.ts';
import { SchemaEventMsg } from '../../server/threads/itc.ts';
import { asyncSetTimeout } from '../../utility/common_utils.ts';
import { transaction } from '../../resources/transaction.ts';
import { Resource, searchOpening, releaseSearchOpening } from '../../resources/Resource.ts';
import { RecordObject } from '../../resources/RecordEncoder.ts';
import type {
	Condition,
	Query,
	Context,
	Select,
	Id,
	DirectCondition,
	Operator,
} from '../../resources/ResourceInterface.ts';
import { collapseData } from '../../resources/tracked.ts';
import { relatedRecordData, storedFields, withUnavailableReadsRefused } from '../../resources/Table.ts';
import { CHECKS_BUDGET, EventLoopBudget } from '../../utility/eventLoopBudget.ts';
import { errorToString } from '../../utility/logging/harper_logger.ts';
import { RocksDatabase } from '@harperfast/rocksdb-js';
import { boundedAuditPruneEnd, raiseAuditFloor } from '../../resources/auditStore.ts';
import { originFloorsDurable } from '../../resources/originClosedFloor.ts';
import { BridgeMethods } from './BridgeMethods.ts';
import lmdbGetBackup from './lmdbBridge/lmdbMethods/lmdbGetBackup.ts';
import { createBackupStream, resolveSingleRootStore } from '../rocksdbBackup.ts';
import { DeleteTransactionLogsBeforeResults } from './DeleteTransactionLogsBeforeResults.ts';
import type { Readable } from 'node:stream';

const { HDB_ERROR_MSGS } = hdbErrors;
const DEFAULT_DATABASE = 'data';
const DELETE_CHUNK = 10000;
const DELETE_PAUSE_MS = 10;

export type SearchByConditionsRequest = Query &
	Context & {
		schema?: string;
		database?: string;
		table: string;
		get_attributes: Select;
		hdb_user?: Context['user'];
		reverse?: boolean;
		operator?: Operator;
	};

function afterOpening(results: any) {
	const opening = searchOpening(results);
	return opening
		? opening.then(
				() => results,
				(error) => {
					releaseSearchOpening(opening);
					throw error;
				}
			)
		: results;
}

/**
 * Bridge between the operations/REST/SQL API layer and the underlying resource layer.
 * Handles search (by conditions, hash, or value), schema/table/attribute CRUD, record
 * create/update/upsert/delete, audit log read/purge, and backup operations.
 */
export class ResourceBridge extends BridgeMethods {
	async searchByConditions(searchObject: SearchByConditionsRequest) {
		validateFullTextScoringOptions(searchObject);
		if (searchObject.select !== undefined) searchObject.get_attributes = searchObject.select;

		const table = getTable(searchObject);
		if (!table) {
			throw new ClientError(`Table ${searchObject.table} not found`);
		}

		searchObject.conditions = searchObject.conditions.map(mapCondition);
		function mapCondition(condition: Condition) {
			if ('conditions' in condition && condition.conditions) {
				condition.conditions = condition.conditions.map(mapCondition);
				return condition;
			} else {
				const c = condition as DirectCondition;
				validateFullTextScoringOptions(c, fullTextComparatorMode(c.comparator ?? c.search_type));
				return {
					attribute: c.attribute ?? c.search_attribute,
					comparator: c.comparator ?? c.search_type,
					value: c.value !== undefined ? c.value : c.search_value, // null is valid value
					...(c.fuzzyDistance === undefined ? null : { fuzzyDistance: c.fuzzyDistance }),
					...(c.fuzzyTranspositions === undefined ? null : { fuzzyTranspositions: c.fuzzyTranspositions }),
					...(c.fields === undefined ? null : { fields: c.fields }),
					...(c.boost === undefined ? null : { boost: c.boost }),
					...(c.should === undefined ? null : { should: c.should }),
					...(c.includeHighlights === undefined ? null : { includeHighlights: c.includeHighlights }),
					...(c.maxIndexLagMilliseconds === undefined ? null : { maxIndexLagMilliseconds: c.maxIndexLagMilliseconds }),
					...(c.waitForIndexMilliseconds === undefined
						? null
						: { waitForIndexMilliseconds: c.waitForIndexMilliseconds }),
				};
			}
		}

		const validationError = searchValidator(searchObject, 'conditions');
		if (validationError) {
			throw handleHDBError(validationError, validationError.message, 400, undefined, undefined, true);
		}

		const results = table.search(
			{
				conditions: searchObject.conditions,
				//set the operator to always be lowercase for later evaluations
				operator: searchObject.operator ? (searchObject.operator as any).toLowerCase() : undefined,
				limit: searchObject.limit,
				offset: searchObject.offset,
				reverse: searchObject.reverse,
				select: getSelect(searchObject, table),
				sort: searchObject.sort,
				allowFullScan: true, // operations API can do full scans by default, but REST is more cautious about what it allows
			} as any,
			{
				user: searchObject.hdb_user,
				onlyIfCached: searchObject.onlyIfCached,
				noCacheStore: searchObject.noCacheStore,
				noCache: searchObject.noCache,
				replicateFrom: searchObject.replicateFrom,
			}
		);
		return results?.then ? results.then(afterOpening) : afterOpening(results);
	}

	/**
	 * Writes new table data to the system tables creates the environment file and creates two datastores to track created and updated
	 * timestamps for new table data.
	 * @param tableSystemData
	 * @param tableCreateObj
	 */
	async createTable(tableSystemData, tableCreateObj) {
		let attributes = tableCreateObj.attributes;
		const schemaDefined = Boolean(attributes);
		const primaryKeyName = tableCreateObj.primary_key || tableCreateObj.hash_attribute;
		if (attributes) {
			// allow for attributes to be specified, but do some massaging to make sure they are in the right form
			for (const attribute of attributes) {
				if (attribute.is_primary_key) {
					attribute.isPrimaryKey = true;
					delete attribute.is_primary_key;
				} else if (attribute.name === primaryKeyName && primaryKeyName) attribute.isPrimaryKey = true;
			}
		} else {
			// legacy default schema for tables created through operations API without attributes
			if (!primaryKeyName)
				throw new ClientError('A primary key must be specified with a `primary_key` property or with `attributes`');
			attributes = [
				{ name: primaryKeyName, isPrimaryKey: true },
				{ name: '__createdtime__', indexed: true },
				{ name: '__updatedtime__', indexed: true },
			];
		}
		table({
			database: tableCreateObj.database ?? tableCreateObj.schema,
			table: tableCreateObj.table,
			attributes,
			schemaDefined,
			expiration: tableCreateObj.expiration,
			eviction: tableCreateObj.eviction,
			audit: tableCreateObj.audit,
		});
	}

	async createAttribute(createAttributeObj) {
		await getTable(createAttributeObj).addAttributes([
			{
				name: createAttributeObj.attribute,
				indexed: createAttributeObj.indexed ?? true,
			} as any,
		]);
		return `attribute ${createAttributeObj.schema}.${createAttributeObj.table}.${createAttributeObj.attribute} successfully created.`;
	}

	async dropAttribute(dropAttributeObj) {
		const Table = getTable(dropAttributeObj);
		await Table.removeAttributes([dropAttributeObj.attribute]);
		// legacy behavior of deleting all the property values
		if (!Table.schemaDefined) await Table.stripAttributeValues([dropAttributeObj.attribute]);
		return `successfully deleted ${dropAttributeObj.schema}.${dropAttributeObj.table}.${dropAttributeObj.attribute}`;
	}

	dropTable(dropTableObject): Promise<boolean> {
		// A peer's forwarded drop arrives with `replicated: false` (so it is not re-broadcast) and carries the origin's
		// drop time; a client's `replicated: false` is this node's business only.
		if (dropTableObject[REPLICATED_FROM])
			return getTable(dropTableObject).dropTable({ peer: true, droppedTime: dropTableObject.droppedTime });
		return getTable(dropTableObject).dropTable(dropTableObject.replicated === false ? { localOnly: true } : undefined);
	}

	createSchema(createSchemaObj) {
		database({
			database: createSchemaObj.schema,
			table: null,
		});
		return signalling.signalSchemaChange(
			new SchemaEventMsg(process.pid, OPERATIONS_ENUM.CREATE_SCHEMA, createSchemaObj.schema)
		);
	}

	async dropSchema(dropSchemaObj) {
		const preparationId = randomUUID();
		const { rootPaths } = databaseDropPreparationTargets(dropSchemaObj.schema);
		const completion = () => {
			const message: any = new SchemaEventMsg(process.pid, OPERATIONS_ENUM.DROP_SCHEMA, dropSchemaObj.schema);
			message.dropPreparationId = preparationId;
			message.dropPreparationOwnerThreadId = threadId;
			message.dropPreparationRootPaths = rootPaths;
			return message;
		};
		const preparation: any = completion();
		preparation.prepareDrop = true;
		claimDatabaseDropPreparations(rootPaths, preparationId, threadId, dropSchemaObj.schema);
		try {
			await signalling.signalSchemaChangeToPeers(preparation);
			await dropDatabase(dropSchemaObj.schema, rootPaths);
		} finally {
			// The first round reaches current peers before local release; the second catches a worker whose
			// startup snapshot inherited the fence. Cleanup-proven job workers are already exiting.
			await signalling.signalSchemaChange(completion(), {
				peersFirst: true,
				includeJobWorkers: 'active',
				peerRounds: 2,
			});
			releaseDatabaseDropPreparations(rootPaths, preparationId);
		}
	}

	async updateRecords(updateObj) {
		updateObj.requires_existing = true;
		return this.upsertRecords(updateObj);
	}

	async createRecords(updateObj) {
		updateObj.requires_no_existing = true;
		return this.upsertRecords(updateObj);
	}

	/**
	 * Create-or-replace: the stored record becomes exactly the submitted one, so an attribute the
	 * request omits is REMOVED rather than kept. `update`/`upsert` merge (`Table.patch`), which is the
	 * v4-compatible behaviour every existing client depends on and is why this is a separate operation
	 * rather than a flag on those. Equivalent to REST `PUT /Table/id` — same `Table.put`, so the same
	 * audit type, replication shape, and retained `__createdtime__`.
	 */
	async putRecords(putObj) {
		return this.upsertRecords(putObj, true);
	}

	async upsertRecords(upsertObj, fullRecord = false) {
		const { attributes } = insertUpdateValidate(upsertObj);

		let new_attributes;
		// `fullRecord` arrives as an ARGUMENT, never as a field on the request. Reading it off
		// `upsertObj` would let a client send `full_record: true` with an `update` and get a replace —
		// which makes the operation name stop describing the write, and bypasses the attribute-scoped
		// `put` denial in `verifyPerms`, since that is keyed on the operation.
		//
		// Without it a write over an existing record merges (`Table.patch`), so an attribute the caller
		// omitted keeps its stored value and `null` stores a null. That merge is the v4-compatible
		// behaviour `update`/`upsert` must keep; HarperFast/studio#1643 is the removal case it cannot
		// serve, and `put` is the operation that can.
		//
		// A put is also one operation where a client emulating removal needs two: the record is never
		// absent between them, subscribers see a single write rather than a delete followed by an
		// insert, and `__createdtime__` survives (`Table._writeUpdate` retains the stored created time
		// on a full update and only stamps a new one for a new entry).
		const Table = getTable(upsertObj);
		const context: Context = {
			user: upsertObj.hdb_user,
			expiresAt: upsertObj.expiresAt,
			originatingOperation: upsertObj.operation,
		};
		if (upsertObj.replicateTo) context.replicateTo = upsertObj.replicateTo;
		if (upsertObj.replicatedConfirmation != null) context.replicatedConfirmation = upsertObj.replicatedConfirmation;
		return transaction(context, async (transaction) => {
			if (!Table.schemaDefined) {
				new_attributes = [];
				for (const attribute_name of attributes) {
					const existingAttribute = Table.attributes.find(
						(existingAttribute) => existingAttribute.name == attribute_name
					);
					if (!existingAttribute) {
						new_attributes.push(attribute_name);
					}
				}
				if (new_attributes.length > 0) {
					await Table.addAttributes(
						new_attributes.map((name) => ({
							name,
							indexed: true,
						}))
					);
				}
			}

			const keys = [];
			const skipped = [];
			let evaluateSet;
			for (const record of upsertObj.records) {
				const id = record[Table.primaryKey];
				let existingRecord = id != undefined && (await Table.get(id, context));
				if ((upsertObj.requires_existing && !existingRecord) || (upsertObj.requires_no_existing && existingRecord)) {
					skipped.push(record[Table.primaryKey]);
					continue;
				}
				for (const key in record) {
					if (Object.prototype.hasOwnProperty.call(record, key)) {
						let value = record[key];
						if (typeof value === 'function') {
							// not annotated on failure: a resolver may throw one shared error to every caller
							const valueResults = existingRecord
								? (evaluateSet ??= setExpressionEvaluator(Table, context.user))(existingRecord, value, key)
								: value([[existingRecord]]);
							if (Array.isArray(valueResults)) {
								value = valueResults[0].func_val;
								record[key] = value;
							}
						}
					}
				}
				// Keyed on whether there IS a record to remove from, not on which operation asked. Guarding
				// the insert flag alone left `upsert` with no primary key reaching the same silent partial
				// write one branch over: `insertUpdateValidate` requires a hash attribute only for
				// `update`, so such a record takes the `id == undefined → Table.create` path and stored an
				// auto-keyed record with the named attributes stripped, returning 200.
				if (id == undefined) {
					// Typed `Promise<Id>`, `create` resolves to the resource, or the record on a `loadAsInstance = false` table.
					const created: any = await Table.create(record, context);
					keys.push(Table.loadAsInstance === false ? created?.[Table.primaryKey] : created.getId());
				} else {
					await (existingRecord && !fullRecord ? Table.patch(record, context) : Table.put(record, context));
					keys.push(record[Table.primaryKey]);
				}
			}
			return {
				txn_time: (transaction as any).timestamp,
				written_hashes: keys,
				new_attributes,
				skipped_hashes: skipped,
			};
		});
	}

	/** `storedKeys`: the ids were read back from storage (`records` always are). */
	async deleteRecords(deleteObj, storedKeys = false) {
		const Table: any = getTable(deleteObj);
		const suppliedIds = deleteObj.ids || deleteObj.hash_values;
		if (suppliedIds && (typeof suppliedIds === 'string' || typeof suppliedIds[Symbol.iterator] !== 'function')) {
			throw new ClientError('The ids to delete must be an array', 400);
		}
		const ids: Id[] = !suppliedIds
			? deleteObj.records.map((record) => record[Table.primaryKey])
			: Array.isArray(suppliedIds)
				? suppliedIds
				: Array.from(suppliedIds);
		const exactKeys = storedKeys || !suppliedIds;
		// Table.delete(id) reads an id that is not a key value as a query, and `{}` matches the whole
		// table. Joi does not cover the SQL and internal callers.
		for (let i = 0; i < ids.length; i++) {
			const id = ids[i];
			if (id == null) throw new ClientError('Invalid primary key of null', 400);
			if (!exactKeys && !isRecordId(id)) throw new ClientError(`Invalid primary key at index ${i}`, 400);
		}
		const context: Context = { user: deleteObj.hdb_user };
		if (deleteObj.replicateTo) context.replicateTo = deleteObj.replicateTo;
		if (deleteObj.replicatedConfirmation != null) context.replicatedConfirmation = deleteObj.replicatedConfirmation;
		return transaction(context, async (transaction) => {
			const deleted = [];
			const skipped = [];
			for (const id of ids) {
				// A bare array argument is split at its first object part, so a stored key goes in a target.
				if (await Table.delete(exactKeys ? { id } : id, context)) deleted.push(id);
				else skipped.push(id);
			}
			return createDeleteResponse(deleted, skipped, (transaction as any).timestamp);
		});
	}

	/**
	 * Deletes all records in a schema.table that fall behind a passed date.
	 * @param deleteObj
	 * {
	 *     operation: 'delete_records_before' <string>,
	 *     date: ISO-8601 format YYYY-MM-DD <string>,
	 *     schema: Schema where table resides <string>,
	 *     table: Table to delete records from <string>,
	 * }
	 * @returns {undefined}
	 */
	async deleteRecordsBefore(deleteObj) {
		const Table: any = getTable(deleteObj);
		if (!Table.createdTimeProperty) {
			throw new ClientError(
				`Table must have a '__createdtime__' attribute or @createdTime timestamp defined to perform this operation`
			);
		}

		const recordsToDelete = await Table.search({
			conditions: [
				{
					attribute: Table.createdTimeProperty.name,
					value: Date.parse(deleteObj.date),
					comparator: VALUE_SEARCH_COMPARATORS.LESS,
				},
			],
		} as any);

		let deleteCalled = false;
		const deletedIds = [];
		const skippedIds = [];
		let i = 0;
		let ids = [];
		const chunkDelete = async () => {
			const deleteRes = await this.deleteRecords(
				{
					schema: deleteObj.schema,
					table: deleteObj.table,
					ids,
				},
				true
			);
			deletedIds.push(...deleteRes.deleted_hashes);
			skippedIds.push(...deleteRes.skipped_hashes);
			await asyncSetTimeout(DELETE_PAUSE_MS);
			ids = [];
			deleteCalled = true;
		};

		for await (const records of recordsToDelete) {
			ids.push(records[Table.primaryKey]);
			i++;
			if (i % DELETE_CHUNK === 0) {
				await chunkDelete();
			}
		}

		if (ids.length > 0) await chunkDelete();

		if (!deleteCalled) {
			return { message: 'No records found to delete' };
		}

		return createDeleteResponse(deletedIds, skippedIds, undefined);
	}

	/**
	 * fetches records by their hash values and returns an Array of the results
	 * @param {SearchByHashObject} searchObject
	 */
	searchByHash(searchObject) {
		if (searchObject.select !== undefined) searchObject.get_attributes = searchObject.select;
		const validationError = searchValidator(searchObject, 'hashes');
		if (validationError) {
			throwSearchValidationError(validationError);
		}
		return getRecords(searchObject);
	}

	/**
	 * Called by some SQL functions
	 * @param searchObject
	 */
	async getDataByHash(searchObject) {
		const map = new Map();
		searchObject._returnKeyValue = true;
		for await (const { key, value } of getRecords(searchObject, true) as any) {
			map.set(key, value);
		}
		return map;
	}

	searchByValue(searchObject: SearchObject, comparator?: string) {
		if (comparator && VALUE_SEARCH_COMPARATORS_REVERSE_LOOKUP[comparator] === undefined) {
			throw new Error(`Value search comparator - ${comparator} - is not valid`);
		}
		const obj = searchObject as any;
		if (obj.select !== undefined) obj.get_attributes = obj.select;
		if (obj.search_attribute !== undefined) obj.attribute = obj.search_attribute;
		if (obj.search_value !== undefined) obj.value = obj.search_value;

		const validationError = searchValidator(searchObject, 'value');
		if (validationError) {
			throwSearchValidationError(validationError);
		}

		const table = getTable(searchObject);
		if (!table) {
			throw new ClientError(`Table ${searchObject.table} not found`);
		}
		let value: any = searchObject.value;
		if (typeof value === 'string' && value.includes('*')) {
			if (value.startsWith('*')) {
				if (value.endsWith('*')) {
					if (value !== '*') {
						comparator = 'contains';
						value = value.slice(1, -1);
					}
				} else {
					comparator = 'ends_with';
					value = value.slice(1);
				}
			} else if (value.endsWith('*')) {
				comparator = 'starts_with';
				value = value.slice(0, -1);
			}
		}
		if (comparator === VALUE_SEARCH_COMPARATORS.BETWEEN) value = [value, searchObject.end_value];
		const conditions =
			value === '*'
				? []
				: [
						{
							attribute: searchObject.attribute,
							value,
							comparator,
						},
					];

		return table.search(
			{
				conditions,
				allowFullScan: true,
				limit: searchObject.limit,
				offset: searchObject.offset,
				reverse: searchObject.reverse,
				sort: (searchObject as any).sort,
				select: getSelect(searchObject, table),
			} as any,
			{
				user: searchObject.hdb_user,
				onlyIfCached: (searchObject as any).onlyIfCached,
				noCacheStore: (searchObject as any).noCacheStore,
				noCache: (searchObject as any).noCache,
				replicateFrom: (searchObject as any).replicateFrom,
			}
		);
	}

	async getDataByValue(searchObject: SearchObject, comparator?: string) {
		const map = new Map();
		const table = getTable(searchObject);
		const attrs = searchObject.get_attributes as Select | undefined;
		if (attrs && !attrs.includes(table.primaryKey) && attrs[0] !== '*')
			// ensure that we get the primary key so we can make a mapping
			attrs.push(table.primaryKey);
		for await (const record of this.searchByValue(searchObject, comparator)) {
			map.set(record[table.primaryKey], record);
		}
		return map;
	}

	resetReadTxn(schema, table) {
		getTable({ schema, table })?.primaryStore.resetReadTxn?.();
	}

	/**
	 * Deletes transaction logs before a given timestamp.
	 * @param deleteObj The request body
	 * @returns
	 */
	async deleteTransactionLogsBefore(deleteObj: {
		schema?: string; // deprecated in favor of `database`
		database?: string;
		table?: string; // lmdb only
		timestamp: Date | number | string;
		cleanup_deleted_records?: boolean; // lmdb only
	}): Promise<DeleteTransactionLogsBeforeResults> {
		let totalResults = new DeleteTransactionLogsBeforeResults();
		const before =
			deleteObj.timestamp instanceof Date
				? deleteObj.timestamp.getTime()
				: typeof deleteObj.timestamp === 'string'
					? // Number, not Number.parseInt: parseInt takes a numeric PREFIX ('9999999999999oops' is a
						// year-2286 bound to it, '1e3' is 1) where Number rejects both as NaN. Empty/whitespace is
						// explicit because Number('') and Number('   ') are 0.
						deleteObj.timestamp.trim() === ''
						? Number.NaN
						: Number(deleteObj.timestamp)
					: deleteObj.timestamp;
		// Audit keys are raw float64: NaN and negatives sort above every real timestamp (a range ending
		// there spans the whole log), and Infinity records the unknown sentinel raiseAuditFloor never lifts.
		// Reject anything but a finite non-negative number here, as the 400 it is rather than a server
		// fault. `Number.isFinite` never coerces, so it is the type check too.
		if (!Number.isFinite(before) || before < 0 || Object.is(before, -0))
			throw handleHDBError(
				new Error(),
				`'timestamp' must be a non-negative epoch time or Date, received: ${String(deleteObj.timestamp)}`,
				400,
				undefined,
				undefined,
				true
			);
		const databaseName = deleteObj.database || deleteObj.schema || DEFAULT_DATABASE;
		const table = getTable(deleteObj);
		// A nonexistent table must not fall through to the no-table branch below — on RocksDB that
		// widens a table-scoped request (e.g. a typo) into a whole-database log purge (#2049).
		// Presence check, not truthiness: a table named "0" addressed numerically is still table-scoped.
		if (deleteObj.table != null && !table)
			throw handleHDBError(
				new Error(),
				HDB_ERROR_MSGS.TABLE_NOT_FOUND(databaseName, deleteObj.table),
				404,
				undefined,
				undefined,
				true
			);
		if (!table) {
			// no table, check if any of the tables are RocksDB
			// since all tables share the same transaction log store, we break after the first
			// RocksDB table is found
			const tables = getDatabases()[databaseName];
			if (tables) {
				for (const table of Object.values(tables)) {
					if (table.primaryStore instanceof RocksDatabase) {
						// Clamp before recording: an operator-supplied bound has no ceiling of its own, and a
						// floor above everything reachable never comes down (`raiseAuditFloor` only raises and
						// `establishAuditFloor` skips a store that has a record), so a far-future bound would
						// retire the floor for every table in this database. The purge takes the same clamped
						// bound, so it cannot remove an entry the floor does not cover.
						const pruneEnd = boundedAuditPruneEnd(table.auditStore, before);
						raiseAuditFloor(table.auditStore, pruneEnd);
						// the floor and purge bounds reach disk before the files they account for are unlinked
						if (originFloorsDurable(table.primaryStore)) {
							await table.primaryStore.syncWal();
							// a drop or restore may have closed this handle while the sync was pending
							if (table.primaryStore.status !== 'open') break;
						}
						const deleted = table.primaryStore.purgeLogs({ before: pruneEnd, includeEntryCounts: true });
						totalResults.log_files_deleted += deleted.length;
						totalResults.entries_deleted += deleted.reduce((acc, file) => acc + file.entries, 0);
						break;
					}
				}
			}
		} else if (table.primaryStore instanceof RocksDatabase) {
			// All tables in a RocksDB database share one transaction log with no per-table purge
			// granularity; honoring `table` here would silently purge every sibling table's log (#2049).
			throw handleHDBError(
				new Error(),
				`Table-level transaction log deletion is not supported for RocksDB tables because all tables in a database share one transaction log; to delete the transaction logs for the entire '${databaseName}' database, use delete_transaction_logs_before with only 'database' and 'timestamp'`,
				400,
				undefined,
				undefined,
				true
			);
		} else {
			totalResults.entries_deleted += await table.deleteHistory(before, deleteObj.cleanup_deleted_records);
		}
		return totalResults;
	}

	async readAuditLog(readAuditLogObj) {
		const table = getTable(readAuditLogObj);
		const histories = {};
		switch (readAuditLogObj.search_type) {
			case READ_AUDIT_LOG_SEARCH_TYPES_ENUM.HASH_VALUE:
				// get the history of each record
				for (const id of readAuditLogObj.search_values) {
					histories[id] = (await table.getHistoryOfRecord(id)).map((auditRecord) => {
						let operation = normalizeHistoryOperation(auditRecord.operation, auditRecord.type);
						return {
							operation,
							// the transaction's position in the log, which is what this field has always
							// reported on RocksDB and what groups an atomic transaction (harper#2412)
							timestamp: auditRecord.localTime,
							user_name: auditRecord.user,
							ids: [id],
							records: [auditRecord.value],
						};
					});
				}
				return histories;
			case READ_AUDIT_LOG_SEARCH_TYPES_ENUM.USERNAME: {
				const users = readAuditLogObj.search_values;
				// do a full table scan of the history and find users
				for await (const entry of groupRecordsInHistory(table)) {
					if (users.includes(entry.user_name)) {
						const entriesForUser = histories[entry.user_name] || (histories[entry.user_name] = []);
						entriesForUser.push(entry);
					}
				}
				return histories;
			}
			default:
				return groupRecordsInHistory(
					table,
					readAuditLogObj.search_values?.[0], // start timestamp
					readAuditLogObj.search_values?.[1], // end timestamp
					readAuditLogObj.limit
				);
		}
	}

	async getBackup(getBackupObj: {
		database?: string;
		schema?: string;
		table?: string;
		tables?: string[];
		include_audit?: boolean;
		gzip?: boolean;
		exclude_blobs?: boolean;
		/** Set by a node joining the cluster from this snapshot: refused while a base copy is still arriving. */
		snapshot_join?: boolean;
	}): Promise<Readable> {
		const databaseName = getBackupObj.database || getBackupObj.schema || 'data';
		const database = getDatabases()[databaseName];
		assertDatabaseResidencyAvailable(databaseName);
		if (!database) {
			throwIfUnloadedDatabaseHeldByRestore(databaseName);
			throw new ClientError(`Database '${databaseName}' does not exist`, 404);
		}
		const firstTable = database[Object.keys(database)[0]];
		if (!firstTable) {
			throw new ClientError(`Database '${databaseName}' has no tables to back up`);
		}
		if (firstTable.primaryStore.rootStore instanceof RocksDatabase) {
			// RocksDB: stream a fresh full-snapshot tar of the database's current state — no
			// scratch disk, nothing to clean up. Per-engine params are validated descriptively.
			if (getBackupObj.tables || getBackupObj.table) {
				throw new ClientError(`'tables'/'table' are LMDB-only options; RocksDB backups are always whole-database`);
			}
			if (getBackupObj.include_audit !== undefined) {
				throw new ClientError(
					`'include_audit' is an LMDB-only option; RocksDB backups always include the transaction log`
				);
			}
			if (getBackupObj.gzip !== undefined && typeof getBackupObj.gzip !== 'boolean') {
				throw new ClientError(`'gzip' must be a boolean`);
			}
			if (getBackupObj.exclude_blobs !== undefined && typeof getBackupObj.exclude_blobs !== 'boolean') {
				throw new ClientError(`'exclude_blobs' must be a boolean`);
			}
			if (getBackupObj.snapshot_join !== undefined && typeof getBackupObj.snapshot_join !== 'boolean') {
				throw new ClientError(`'snapshot_join' must be a boolean`);
			}
			const rootStore = resolveSingleRootStore(databaseName);
			// gzip defaults on (it compresses the snapshot substantially); gzip=false opts out.
			// blobs are included by default; exclude_blobs=true streams an engine-only tar.
			return createBackupStream(
				rootStore,
				databaseName,
				getBackupObj.gzip !== false,
				getBackupObj.exclude_blobs === true,
				getBackupObj.snapshot_join === true
			);
		}
		if (getBackupObj.gzip !== undefined) {
			throw new ClientError(`'gzip' is a RocksDB-only option; LMDB backups are gzipped per the accept-encoding header`);
		}
		if (getBackupObj.snapshot_join !== undefined) {
			throw new ClientError(
				`'snapshot_join' is a RocksDB-only option; an LMDB database cannot be joined from a backup`
			);
		}
		return lmdbGetBackup(getBackupObj);
	}
}

const PENDING =
	'a value it holds is not available synchronously (it is still loading, or comes from an asynchronous @computed resolver)';
/**
 * Evaluates a statement's legacy SQL SET expressions, each over the row it updates: the stored fields plus, by
 * name, each attribute the table resolves. `sqlTranslator/DESIGN.md` (SQL column attribution) has what each
 * caller may read and why a value the evaluator cannot have yet fails the statement.
 */
function setExpressionEvaluator(Table: any, user: any) {
	type Expression = (rows: any[][]) => any;
	let existing: any, record: any, stored: any;
	const rowOf = (updating: any) => {
		if (updating === existing) return;
		existing = updating;
		// a `getReturnMutable` table answers `get` with a resource instance
		record = updating instanceof Table ? updating.getRecord() : updating;
		stored = storedFields(record);
	};
	const resolved: Set<string> | undefined = Table.primaryStore.encoder.resolvedAttributeNames;
	if (resolved === undefined)
		return (updating: any, expression: Expression) => {
			rowOf(updating);
			return expression([[stored]]);
		};
	const superUser = user?.role?.permission?.super_user === true;
	const viewed = new WeakMap<object, object>();
	let row: any, reading: string, failed: boolean, failure: unknown, viewing: boolean, assigning: boolean;
	const refuse = (source: string, reason: string, statusCode?: number): never => {
		const used = assigning ? `the value of "${source}"` : `"${source}"`;
		const refusal = new ServerError(`A legacy SQL SET cannot use ${used}: ${reason}. No row was written.`, statusCode);
		if (statusCode === 503) (refusal as any).retryable = true;
		throw refusal;
	};
	const define = (object: any, key: string, value: any) =>
		Object.defineProperty(object, key, { value, enumerable: true, writable: true, configurable: true });
	const walk = (value: any, source: string, live: (record: any, source: string) => any): any => {
		if (value === null || typeof value !== 'object') return value;
		const held = viewed.get(value) ?? value;
		if (held instanceof RecordObject) return live(held, source);
		if (typeof value.then === 'function') {
			value.then(undefined, () => {});
			return refuse(source, PENDING);
		}
		if (held instanceof Resource) {
			// an instance is held as data for every caller, the stored fields under its changes: its record is live
			// only until the instance is saved, and its own getters must stay out of reach
			const data = collapseData(held);
			return walk(data === held ? {} : data instanceof RecordObject ? storedFields(data) : data, source, live);
		}
		// copied only where a member is converted: most values an expression reads or returns hold nothing to convert
		if (Array.isArray(value)) {
			let copy: any[] | undefined;
			for (let index = 0; index < value.length; index++) {
				const element = value[index];
				const walked = walk(element, source, live);
				if (walked !== element) (copy ??= value.slice())[index] = walked;
			}
			return copy ?? value;
		}
		const prototype = Object.getPrototypeOf(value);
		if (prototype !== Object.prototype && prototype !== null) return value;
		let copy: any;
		const keys = Object.keys(value);
		for (let index = 0; index < keys.length; index++) {
			const member = value[keys[index]];
			const walked = walk(member, source, live);
			if (copy === undefined) {
				if (walked === member) continue;
				copy = {};
				for (let prior = 0; prior < index; prior++) define(copy, keys[prior], value[keys[prior]]);
			}
			define(copy, keys[index], walked);
		}
		return copy ?? value;
	};
	// stored fields reach no other table and hold nothing to convert
	const recordData = (live: any, source: string): any =>
		superUser ? asData(relatedRecordData(live), source) : storedFields(live);
	const asData = (value: any, source: string): any => walk(value, source, recordData);
	const view = (live: any, source: string): any => {
		viewing = true;
		const viewOf = new Proxy(live, {
			get: (related, member) =>
				typeof member !== 'string' || Object.hasOwn(related, member) ? related[member] : read(related, member, source),
		});
		viewed.set(viewOf, live);
		return viewOf;
	};
	const read = (owner: any, name: string, source: string): any => {
		try {
			reading = source;
			const value = owner[name];
			if (value === null || typeof value !== 'object') return value;
			return superUser ? walk(value, source, view) : asData(value, source);
		} catch (error) {
			// a SQL function that catches, as the geo functions do, would evaluate this read as an absent operand
			failed = true;
			failure = error;
			throw error;
		}
	};
	// the table calls this where the read happens: a @computed that reads another attribute can turn its promise
	// or its missing resolver into null before any value comes back here
	const refuseUnavailable = (name: string, pending: PromiseLike<unknown> | undefined, relationship: boolean) => {
		try {
			if (pending === undefined) {
				// a record assigned whole is stored as it serializes on this thread, without what it cannot resolve
				if (assigning) return;
				refuse(reading, `the @computed attribute "${name}" has no resolver on the thread running the statement`);
			}
			pending.then(undefined, () => {});
			// only a relationship that is still loading can be had by running the statement again
			refuse(reading, PENDING, relationship ? 503 : 500);
		} catch (error) {
			failed = true;
			failure = error;
			throw error;
		}
	};
	const convert = (value: any) => asData(value, reading);
	const fields = {
		get(target: any, name: string | symbol) {
			if (typeof name !== 'string' || Object.hasOwn(target, name) || !resolved.has(name)) return target[name];
			if (!superUser && Table.propertyResolvers[name]?.definition?.tableClass) return undefined;
			return read(record, name, name);
		},
	};
	return (updating: any, expression: Expression, target: string): any => {
		if (updating !== existing) {
			rowOf(updating);
			row = new Proxy(stored, fields);
		}
		failed = viewing = assigning = false;
		const results = withUnavailableReadsRefused(refuseUnavailable, expression, [[row]]);
		if (failed) throw failure;
		// the write takes data only, so every read a view makes happens here and not while the write serializes it
		if (viewing && Array.isArray(results)) {
			assigning = true;
			reading = target;
			results[0].func_val = withUnavailableReadsRefused(refuseUnavailable, convert, results[0].func_val);
			if (failed) throw failure;
		}
		return results;
	};
}

function throwSearchValidationError(validationError: any): never {
	throw typeof validationError.statusCode === 'number' ? validationError : new ClientError(validationError.message);
}

function getSelect({ get_attributes, hdb_user }: any, table: any) {
	if (get_attributes) {
		if (get_attributes[0] === '*') {
			const metadata = get_attributes.slice(1).filter((name) => name === '$score' || name === '$highlights');
			if (table.schemaDefined && metadata.length === 0) return;
			get_attributes = [
				...table.attributes
					.filter((attribute) => !attribute.computed && !attribute.relationship)
					.map((attribute) => attribute.name),
				...metadata,
			];
		}
		get_attributes = table._authorizeSelectedRelationships(get_attributes, hdb_user);
		get_attributes.forceNulls = true;
		return get_attributes;
	}
}
/**
 * Iterator for asynchronous getting ids from an array
 */
function getRecords(searchObject, returnKeyValue?) {
	const table = getTable(searchObject);
	const select = getSelect(searchObject, table);
	if (!table) {
		throw new ClientError(`Table ${searchObject.table} not found`);
	}
	let lazy;
	if (select && table.attributes.length - select.length > 2 && select.length < 5) lazy = true;
	// we need to get the transaction and ensure that the transaction spans the entire duration
	// of the iteration
	const context = {
		user: searchObject.hdb_user,
		onlyIfCached: searchObject.onlyIfCached,
		noCacheStore: searchObject.noCacheStore,
		noCache: searchObject.noCache,
		replicateFrom: searchObject.replicateFrom,
	};
	let finishedIteration;
	transaction(context, () => new Promise((resolve) => (finishedIteration = resolve)));
	const ids = searchObject.ids || searchObject.hash_values;
	let i = 0;
	let closed = false;
	const budget = new EventLoopBudget();
	return {
		[CHECKS_BUDGET]: true,
		[Symbol.asyncIterator]() {
			return {
				async next() {
					const pause = budget.pause();
					if (pause) await pause;
					if (closed) return { done: true };
					if (i < ids.length) {
						const id = ids[i++];
						let record;
						try {
							record = await table.get({ id, lazy, select } as any, context);
							if (closed) return { done: true };
							record = record && collapseData(record);
						} catch (error) {
							if (closed) return { done: true };
							if (
								error instanceof DatabaseShardingHeldError ||
								(error instanceof DatabaseClosingError && error.code === 'DATABASE_SHARDING_BLOCKED')
							) {
								closed = true;
								finishedIteration();
								throw error;
							}
							record = {
								message: errorToString(error),
							};
						}
						if (returnKeyValue)
							return {
								value: { key: id, value: record },
							};
						else return { value: record };
					} else {
						finishedIteration();
						return { done: true };
					}
				},
				return(value) {
					closed = true;
					finishedIteration();
					return {
						value,
						done: true,
					};
				},
				// eslint-disable-next-line no-unused-vars
				throw(error) {
					closed = true;
					finishedIteration();
					return {
						done: true,
					};
				},
			};
		},
	};
}

/**
 * Gets the table object for the given database and table names.
 * @param operationObject The operation object containing the database and table names
 * @returns The table object or undefined if the table is not found
 */
function getTable(operationObject: { database?: string; schema?: string; table?: string }): Table | undefined {
	const databaseName = operationObject.database || operationObject.schema || DEFAULT_DATABASE;
	const tables = getDatabases()[databaseName];
	assertDatabaseResidencyAvailable(databaseName);
	if (!tables) throw handleHDBError(new Error(), HDB_ERROR_MSGS.SCHEMA_NOT_FOUND(databaseName), 404);
	// Presence check, not truthiness, so a table named "0" resolves when addressed numerically.
	return operationObject.table != null ? tables[operationObject.table] : undefined;
}

/**
 * creates the response object for deletes based on the deleted & skipped hashes
 * @param {[]} deleted - list of hash values successfully deleted
 * @param {[]} skipped - list  of hash values which did not get deleted
 * @param {number} txnTime - the transaction timestamp
 * @returns {{skipped_hashes: [], deleted_hashes: [], message: string}}
 */
function createDeleteResponse(deleted, skipped, txnTime) {
	const total = deleted.length + skipped.length;
	const plural = total === 1 ? 'record' : 'records';

	return {
		message: `${deleted.length} of ${total} ${plural} successfully deleted`,
		deleted_hashes: deleted,
		skipped_hashes: skipped,
		txn_time: txnTime,
	};
}

async function* groupRecordsInHistory(table, start?, end?, limit?) {
	let enqueued;
	let count = 0;
	for await (const entry of table.getHistory(start, end)) {
		let operation = normalizeHistoryOperation(entry.operation, entry.type);
		const { id, localTime: timestamp, value } = entry;
		if (enqueued?.timestamp === timestamp) {
			enqueued.ids.push(id);
			enqueued.records.push(value);
		} else {
			if (enqueued) {
				yield enqueued;
				count++;
				if (limit && limit <= count) {
					enqueued = undefined;
					break;
				}
			}
			enqueued = {
				operation,
				user_name: entry.user,
				timestamp,
				ids: [id],
				records: [value],
			};
		}
	}
	if (enqueued) yield enqueued;
}

/**
 * Which operation a history entry should report: the originating operation when one was recorded,
 * otherwise the physical write type.
 *
 * A recorded `put` is reported as `put`, so replication catch-up replays it as a replace. Only a
 * LEGACY physical put — one with no originating operation, written before `put` existed — is still
 * normalized to `upsert`, which is what produced a physical put back then. Normalizing both would
 * make catch-up patch the replica and retain attributes the source removed.
 */
function normalizeHistoryOperation(originatingOperation, physicalType) {
	if (originatingOperation !== undefined) return originatingOperation;
	return physicalType === 'put' ? 'upsert' : physicalType;
}
