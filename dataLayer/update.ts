'use strict';

import * as search from './search.ts';
import * as globalSchema from '../utility/globalSchema.ts';
import logger from '../utility/logging/harper_logger.ts';
import { ClientError } from '../utility/errors/hdbError.ts';
import * as _write from './insert.ts';
const write = _write;
import clone from 'clone';
import * as memoryEngine from '../sqlTranslator/memoryEngine/index.ts';
import { parse } from '../sqlTranslator/parser/parser.ts';
import * as sqlAst from '../sqlTranslator/parser/ast.ts';
import { isLiteralData } from '../sqlTranslator/legacySqlText.ts';
import * as util from 'node:util';

const pGetTableSchema = util.promisify(globalSchema.getTableSchema);
const pSqlSelect = util.promisify(search.sqlSelect);

import * as terms from '../utility/hdbTerms.ts';
import * as hdbUtils from '../utility/common_utils.ts';
import { astNodes } from '../sqlTranslator/sql_statement_bucket.ts';

const SQL_UPDATE_ERROR_MSG = 'There was a problem performing this update. Please check the logs and try again.';

/**
 * This method is used specifically for SQL UPDATE statements.
 * @method update
 * @param statement
 * @param hdb_user
 * @return
 */
async function updateData({ statement, hdb_user }: any) {
	// legacy SQL fetches rows only for the WHERE, so a SET subquery would have nothing to read; astNodes() visits
	// a shared node once, as a named aggregate's arguments are
	for (const node of astNodes(statement.columns)) {
		if (node instanceof sqlAst.Select) throw new ClientError('Legacy SQL cannot run a subquery in UPDATE SET');
	}
	let tableInfo: any = await pGetTableSchema(statement.table.databaseid, statement.table.tableid);
	let update_record = createUpdateRecord(statement.columns);

	//convert this update statement to a SQL search capable statement
	hdbUtils.backtickASTSchemaItems({ table: statement.table });
	let { table: from, where, queries, exists } = statement;
	let tableClone = clone(from);

	let searchStatement: any = parse(`SELECT ${tableInfo.hash_attribute} FROM ${from.toString()}`).statements[0];
	// the parsed WHERE, not its text: `IS NOT NULL` is written as `IS NOT(NULL)`, which reads back as `IS (NOT NULL)`
	if (!hdbUtils.isEmpty(where)) searchStatement.where = new sqlAst.Expression({ expression: where });
	// a subquery sits in `queries` or `exists` as well as the WHERE, so the search refuses it as it does in a SELECT
	if (queries) searchStatement.queries = queries;
	if (exists) searchStatement.exists = exists;
	//let result = await transaction.writeTransaction(tableInfo.schema, tableInfo.name, async () => {
	let records: any = await pSqlSelect({ statement: searchStatement, hdb_user });
	let newRecords = buildUpdateRecords(update_record, records);
	return updateRecords(tableClone, newRecords, hdb_user);
	//});
	//await write.flush({ schema: tableInfo.schema, table: tableInfo.name });
	//return result;
}

/**
 * creates a json object based on the AST
 * @param columns
 */
function createUpdateRecord(columns: any[]) {
	try {
		let record = {};

		columns.forEach((column) => {
			if (isLiteralData(column.expression)) {
				record[column.column.columnid] = column.expression.value ?? null;
			} else {
				record[column.column.columnid] = memoryEngine.compile(
					`SELECT ${column.expression.toString()} AS [${terms.FUNC_VAL}] FROM ?`
				);
			}
		});

		return record;
	} catch (err) {
		if (err instanceof ClientError) throw err;
		logger.error(err);
		throw new Error(SQL_UPDATE_ERROR_MSG);
	}
}

/**
 * Description
 * @method buildUpdateRecords
 * @param {{}} update_record
 * @param {[]} records
 * @return
 */
function buildUpdateRecords(update_record: any, records: any[]) {
	if (hdbUtils.isEmptyOrZeroLength(records)) {
		return [];
	}

	return records.map((record) => Object.assign(record, update_record));
}

/**
 * Description
 * @method updateRecords
 * @param  table
 * @param {[{}]} records
 * @param {{}} hdb_user
 * @return
 */
async function updateRecords(table: any, records: any[], hdb_user: any) {
	let updateObject = {
		operation: 'update',
		schema: table.databaseid_orig,
		table: table.tableid_orig,
		records,
		hdb_user,
	};

	let res = await write.update(updateObject);

	try {
		// We do not want the API returning the new attributes property.
		delete res.new_attributes;
		delete res.txn_time;
	} catch (deleteErr) {
		logger.error(`Error delete new_attributes from update response: ${deleteErr}`);
	}

	return res;
}
export { updateData as update };
