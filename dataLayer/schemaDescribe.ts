import { RocksDatabase } from '@harperfast/rocksdb-js';
('use strict');

import logger from '../utility/logging/harper_logger.ts';
import { validateBySchema } from '../validation/validationWrapper.ts';
import Joi from 'joi';
import * as hdbUtils from '../utility/common_utils.ts';
import { handleHDBError, ClientError } from '../utility/errors/hdbError.ts';
import { HDB_ERROR_MSGS, HTTP_STATUS_CODES } from '../utility/errors/commonErrors.ts';

import { getDatabases as _getDatabases } from '../resources/databases.ts';
const getDatabases = _getDatabases;
import fs from 'fs-extra';
import * as envMngr from '../utility/environment/environmentManager.ts';
import { isOperationAuthorizationBypassed } from '../server/serverHelpers/operationAuthorizationState.ts';
import { EventLoopBudget } from '../utility/eventLoopBudget.ts';

try {
	envMngr.initSync();
} catch {
	/* tolerate ESM cycle TDZ; bin entry will re-call later */
}
/**
 * This method is exposed to the API and internally for system operations.  If the op is being made internally, the `opObj`
 * argument is not passed and, therefore, no permissions are used to filter the final schema metadata results.
 * @param opObj
 * @returns {Promise<{}|HdbError>}
 */
export async function describeAll(opObj: any = {}) {
	try {
		const sysCall = hdbUtils.isEmptyOrZeroLength(opObj);
		const bypassAuth = isOperationAuthorizationBypassed();
		let rolePerms;
		let isSu;
		if (!sysCall && !bypassAuth) {
			rolePerms = opObj.hdb_user?.role?.permission;
			isSu = rolePerms?.super_user;
		}
		let databases = getDatabases();
		let schemaList = Object.create(null);
		let schemaPerms = Object.create(null);
		let tResults = [];
		const exact_count = opObj?.exact_count;
		const skip_record_count = opObj?.skip_record_count;
		const include_computed = opObj?.include_computed;
		// a table's count checks its own budget, so counts too short to pause would carry the describe through every table;
		// the check follows each table, so for...in skips a table dropped during the pause
		const budget = new EventLoopBudget();
		for (let schema in databases) {
			schemaList[schema] = true;
			if (!sysCall && !isSu && !bypassAuth) schemaPerms[schema] = opObj.hdb_user?.role?.permission[schema]?.describe;
			let tables = databases[schema];
			for (let table in tables) {
				try {
					let desc;
					if (sysCall || isSu || bypassAuth) {
						desc = await descTable({ schema, table, exact_count, skip_record_count, include_computed });
					} else if (rolePerms && rolePerms[schema].describe && rolePerms[schema].tables[table].describe) {
						const tAttrPerms = rolePerms[schema].tables[table].attribute_permissions;
						desc = await descTable({ schema, table, exact_count, skip_record_count, include_computed }, tAttrPerms);
					}
					if (desc) {
						tResults.push(desc);
					}
				} catch (e) {
					logger.error(e);
				}
				const pause = budget.pauseNow();
				if (pause) await pause;
			}
		}

		let hdbDescription = Object.create(null);
		for (let t in tResults) {
			if (sysCall || isSu || bypassAuth) {
				if (hdbDescription[tResults[t].schema] == null) {
					hdbDescription[tResults[t].schema] = Object.create(null);
				}

				hdbDescription[tResults[t].schema][tResults[t].name] = tResults[t];
				if (schemaList[tResults[t].schema]) {
					delete schemaList[tResults[t].schema];
				}
			} else if (schemaPerms[tResults[t].schema]) {
				if (hdbDescription[tResults[t].schema] == null) {
					hdbDescription[tResults[t].schema] = Object.create(null);
				}

				hdbDescription[tResults[t].schema][tResults[t].name] = tResults[t];
				if (schemaList[tResults[t].schema]) {
					delete schemaList[tResults[t].schema];
				}
			}
		}

		for (let schema in schemaList) {
			if (sysCall || isSu || bypassAuth) {
				hdbDescription[schema] = Object.create(null);
			} else if (schemaPerms[schema]) {
				hdbDescription[schema] = Object.create(null);
			}
		}
		return hdbDescription;
	} catch (e) {
		logger.error('Got an error in describeAll');
		logger.error(e);
		return handleHDBError(new Error(), HDB_ERROR_MSGS.DESCRIBE_ALL_ERR);
	}
}

/**
 * This method will return the metadata for a table - if `attrPerms` are passed as an argument (or included in the `describeTableObject` arg),
 * the final results w/ be filtered based on those permissions
 *
 * @param describeTableObject
 * @param attrPerms - optional - permissions for the role requesting metadata for the table used when chained to other
 * internal operations.  If this method is hit via the API, perms will be grabbed from the describeTableObject which
 * includes the users role and permissions.
 * @returns {Promise<{}|*>}
 */
async function descTable(describeTableObject: any, attrPerms?: any) {
	hdbUtils.transformReq(describeTableObject);
	let { schema, table } = describeTableObject;
	schema = schema?.toString();
	table = table?.toString();
	let tableAttrPerms = attrPerms;

	//If the describeTableObject includes a `hdb_user` value, it is being called from the API and we can grab the user's
	// role permissions from there
	if (describeTableObject.hdb_user && !describeTableObject.hdb_user?.role?.permission?.super_user) {
		tableAttrPerms = describeTableObject.hdb_user?.role?.permission[schema]?.tables[table]?.attribute_permissions;
	}

	const validation = validateBySchema(
		describeTableObject,
		Joi.object({
			database: Joi.string(),
			table: Joi.string().required(),
			exact_count: Joi.boolean().strict(),
			skip_record_count: Joi.boolean().strict(),
			include_computed: Joi.boolean().strict(),
		})
	);
	if (validation) throw new ClientError(validation.message);

	let databases = getDatabases();
	let tables = databases[schema];
	if (!tables) {
		throw handleHDBError(
			new Error(),
			HDB_ERROR_MSGS.SCHEMA_NOT_FOUND(describeTableObject.schema),
			HTTP_STATUS_CODES.NOT_FOUND
		);
	}
	let tableObj: any = tables[table];
	if (!tableObj)
		throw handleHDBError(
			new Error(),
			HDB_ERROR_MSGS.TABLE_NOT_FOUND(describeTableObject.schema, describeTableObject.table),
			HTTP_STATUS_CODES.NOT_FOUND
		);

	function pushAtt(att) {
		if (!att.computed || describeTableObject.include_computed)
			attributes.push({
				attribute: att.attribute,
				type: att.type,
				elements: att.elements?.type,
				indexed: att.indexed,
				is_primary_key: att.isPrimaryKey,
				assigned_created_time: att.assignCreatedTime,
				assigned_updated_time: att.assignUpdatedTime,
				nullable: att.nullable,
				computed: att.computed ? true : undefined, // only include if computed
				embed: att.embed ? { source: att.embed.source, model: att.embed.model } : undefined,
				decide: att.decide
					? {
							source: att.decide.source,
							model: att.decide.model,
							confidence: att.decide.confidence,
							decision: att.decide.decision,
							instructions: att.decide.instructions,
							schema: att.decide.schema,
						}
					: undefined,
				properties: att.properties
					? att.properties.map((prop) => {
							return { type: prop.type, name: prop.name };
						})
					: undefined,
			});
	}

	let attributes = [];
	let readableAttributes: Set<string> | undefined;
	if (tableAttrPerms?.length) {
		let permittedAttr = Object.create(null);
		let readableAttr = Object.create(null);
		tableAttrPerms.forEach((a) => {
			if (a.describe) permittedAttr[a.attribute_name] = true;
			if (a.read) readableAttr[a.attribute_name] = true;
		});
		readableAttributes = new Set(Object.keys(readableAttr));

		tableObj.attributes.forEach((a) => {
			if (permittedAttr[a.name]) pushAtt(a);
		});
	} else {
		tableObj.attributes?.forEach((att) => pushAtt(att));
	}
	let db_size;
	try {
		if (tableObj.primaryStore instanceof RocksDatabase) {
			db_size = tableObj.getSize() + (tableObj.getAuditSize() ?? 0);
		} else {
			db_size = (await fs.stat(tableObj.primaryStore.path)).size;
		}
	} catch (error) {
		logger.warn(`unable to get database size`, error);
	}
	let tableResult: any = {
		schema,
		name: tableObj.tableName,
		primary_key: tableObj.attributes.find((attribute) => attribute.isPrimaryKey || attribute.isPrimaryKey)?.name,
		audit: tableObj.audit,
		schema_defined: tableObj.schemaDefined,
		attributes,
		db_size,
		engine: tableObj.storageEngine,
	};
	if (tableObj.replicate !== undefined) tableResult.replicate = tableObj.replicate;
	if (tableObj.expirationMS || tableObj.evictionMS) tableResult.expiration = tableObj.expirationMS / 1000 + 's';
	if (tableObj.sealed !== undefined) tableResult.sealed = tableObj.sealed;
	if (tableObj.cacheControl != null) tableResult.cacheControl = tableObj.cacheControl;
	if ((tableObj as any).sources?.length > 0)
		tableResult.sources = (tableObj as any).sources
			.map((source: any) => source.name)
			.filter((source: any) => source && source !== 'Replicator');
	if (tableObj.fullTextIndexes?.length > 0) {
		const { fullTextDerivedIndexReadiness } = await import('../resources/derivedIndexes.ts');
		tableResult.full_text_indexes = tableObj.fullTextIndexes
			.map((definition: any) => {
				const fields = definition.fields.filter(
					(field: any) => !readableAttributes || readableAttributes.has(field.name)
				);
				if (fields.length === 0) return;
				const readiness = fullTextDerivedIndexReadiness(tableObj, definition.name);
				return {
					name: definition.name,
					fields: fields.map(({ name, weight, mediaType, highlight }: any) => ({
						name,
						weight,
						...(mediaType ? { media_type: mediaType } : null),
						...(highlight ? { highlight: true } : null),
					})),
					analyzer: definition.analyzer,
					stop_words: definition.stopWords,
					positions: definition.positions,
					surface_terms: definition.surfaceTerms,
					synonyms: definition.synonyms,
					highlighting: definition.highlighting ?? false,
					query_modes: [
						'any',
						'all',
						'fuzzy',
						...(definition.positions ? ['phrase'] : []),
						...(definition.surfaceTerms ? ['prefix', 'fuzzy-prefix'] : []),
					],
					readiness: {
						state: readiness.state,
						...(readiness.reason ? { reason: readiness.reason } : null),
						owner_epoch: readiness.ownerEpoch.toString(),
						rebuild_attempts: readiness.rebuildAttempts,
					},
				};
			})
			.filter(Boolean);
	}

	try {
		// `getRecordCount` scans the table's primary store, which dominates describe latency on large
		// tables -- and `describe_all` pays it serially for every table. Callers that only need schema
		// /metadata can pass `skip_record_count: true` to omit the scan, and the replica count and size
		// sample with it, and fetch the count separately
		// (e.g. asynchronously). The remaining stats below are all small per-table storage reads.
		if (!describeTableObject.skip_record_count) {
			const recordCount = await tableObj.getRecordCount({ exactCount: !!describeTableObject.exact_count });
			tableResult.record_count = recordCount.recordCount;
			tableResult.estimated_record_range = recordCount.estimatedRange;
			const replicas = await tableObj.getReplicaStats?.({ exactCount: !!describeTableObject.exact_count });
			if (replicas) {
				tableResult.replica_count = replicas.count;
				tableResult.replica_size_estimate = replicas.sizeEstimate;
			}
		}
		tableResult.table_size = tableObj.getSize();
		tableResult.db_audit_size = tableObj.getAuditSize();
		const structureCounts = tableObj.getStructureCounts?.();
		if (structureCounts) {
			tableResult.typed_structures_enabled = structureCounts.typedEnabled;
			tableResult.typed_structure_count = structureCounts.typed;
			tableResult.typed_structure_limit = structureCounts.typedLimit;
			tableResult.classic_structure_count = structureCounts.classic;
		}
		let auditStore = tableObj.auditStore;
		if (auditStore) {
			for (let key of auditStore.getKeys({ reverse: true, limit: 1 })) {
				tableResult.last_updated_record = key[0];
			}
		}
		if (!tableResult.last_updated_record && tableObj.indices.__updatedtime__) {
			for (let key of tableObj.indices.__updatedtime__.getKeys({ reverse: true, limit: 1 })) {
				tableResult.last_updated_record = key;
			}
		}
	} catch (e) {
		logger.warn(`unable to stat table dbi due to ${e}`);
	}
	return tableResult;
}

/**
 * Returns the schema metadata filtered based on permissions for the user role making the request
 *
 * @param describeSchemaObject
 * @returns {Promise<Record<string, any>>}
 */
export async function describeSchema(describeSchemaObject: any) {
	hdbUtils.transformReq(describeSchemaObject);

	const validation = validateBySchema(
		describeSchemaObject,
		Joi.object({
			database: Joi.string(),
			exact_count: Joi.boolean().strict(),
			skip_record_count: Joi.boolean().strict(),
			include_computed: Joi.boolean().strict(),
		})
	);
	if (validation) throw new ClientError(validation.message);

	let schemaPerms;

	if (describeSchemaObject.hdb_user && !describeSchemaObject.hdb_user?.role?.permission?.super_user) {
		schemaPerms = describeSchemaObject.hdb_user?.role?.permission[describeSchemaObject.schema];
	}
	const schemaName = describeSchemaObject.schema.toString();

	let databases = getDatabases();
	let schema = databases[schemaName];
	if (!schema) {
		throw handleHDBError(
			new Error(),
			HDB_ERROR_MSGS.SCHEMA_NOT_FOUND(describeSchemaObject.schema),
			HTTP_STATUS_CODES.NOT_FOUND
		);
	}
	let results = Object.create(null);
	const budget = new EventLoopBudget();
	for (let tableName in schema) {
		let table_perms;
		if (schemaPerms && schemaPerms.tables[tableName]) {
			table_perms = schemaPerms.tables[tableName];
		}
		if (hdbUtils.isEmpty(table_perms) || table_perms.describe) {
			let data = await descTable(
				{
					schema: describeSchemaObject.schema,
					table: tableName,
					exact_count: describeSchemaObject.exact_count,
					skip_record_count: describeSchemaObject.skip_record_count,
					include_computed: describeSchemaObject.include_computed,
				},
				table_perms ? table_perms.attribute_permissions : null
			);
			if (data) {
				results[data.name] = data;
			}
		}
		const pause = budget.pauseNow();
		if (pause) await pause;
	}
	return results;
}
export { descTable as describeTable };
