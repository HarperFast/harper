'use strict';

import * as insert from '../dataLayer/insert.ts';
import * as util from 'node:util';
const cbInsertInsert = util.callbackify(insert.insert);
import { sqlSelect } from '../dataLayer/search.ts';
import { update } from '../dataLayer/update.ts';
const cbUpdateUpdate = util.callbackify(update);
import { convertDelete as deleteTranslator } from './deleteTranslator.ts';
const cbDeleteTranslator = util.callbackify(deleteTranslator);
import * as memoryEngine from './memoryEngine/index.ts';
import * as sqlAst from './parser/ast.ts';
import { parse } from './parser/parser.ts';
import * as opAuth from '../utility/operation_authorization.ts';
import logger from '../utility/logging/harper_logger.ts';
import { assertLegacySqlText, isLiteralData } from './legacySqlText.ts';
import * as hdbUtils from '../utility/common_utils.ts';
import * as terms from '../utility/hdbTerms.ts';
import { ClientError, handleHDBError } from '../utility/errors/hdbError.ts';
import { HTTP_STATUS_CODES } from '../utility/errors/commonErrors.ts';
import * as sqlEngineRouter from '../sqlEngine/router.ts';
import { getOperationAuthorizationState } from '../server/serverHelpers/operationAuthorizationState.ts';

let UNAUTHORIZED_RESPONSE = 403;
const SQL_INSERT_ERROR_MSG = 'There was a problem performing this insert. Please check the logs and try again.';

class ParsedSQLObject {
	ast: any;
	variant: any;
	permissions_checked: boolean;
	constructor() {
		this.ast = undefined;
		this.variant = undefined;
		this.permissions_checked = false;
	}
}

export function evaluateSQL(jsonMessage: any, callback: any) {
	let parsedSql = jsonMessage.parsed_sql_object;
	if (!parsedSql) {
		parsedSql = convertSQLToAST(jsonMessage.sql);
		//TODO; This is a temporary check and should be removed once validation is integrated.
		let schema = undefined;
		let statement = parsedSql.ast.statements[0];
		if (statement instanceof sqlAst.Insert) {
			schema = statement.into.databaseid;
		} else if (statement instanceof sqlAst.Select) {
			schema = statement.from ? statement.from[0].databaseid : null;
		} else if (statement instanceof sqlAst.Update) {
			schema = statement.table.databaseid;
		} else if (statement instanceof sqlAst.Delete) {
			schema = statement.table.databaseid;
		} else {
			logger.error(`AST in evaluateSQL is not a valid SQL type.`);
		}
		if (!(statement instanceof sqlAst.Select) && hdbUtils.isEmptyOrZeroLength(schema)) {
			return callback('No schema specified', null);
		}
	}
	processAST(jsonMessage, parsedSql, (error, results) => {
		if (error) {
			return callback(error);
		}

		callback(null, results);
	});
}

/**
 * Provides a direct path to checking permissions for a given AST.  Returns false if permissions check fails.
 * @param jsonMessage - The JSON inbound message.
 * @param parsedSqlObject - The Parsed SQL statement specified in the inbound json message, of type ParsedSQLObject.
 * @returns {Array} - False if permissions check denys the statement.
 */
export function checkASTPermissions(jsonMessage: any, parsedSqlObject: any, apiOperation?: string) {
	let verifyResult = undefined;
	try {
		verifyResult = opAuth.verifyPermsAST(
			parsedSqlObject.ast.statements[0],
			jsonMessage.hdb_user,
			parsedSqlObject.variant,
			// The top-level API operation for the token-scope check: `sql` for a direct SQL call, but
			// `export_local`/`export_to_s3` when the SQL rides inside a job's search_operation.
			//
			// From the explicit argument or the dispatched operation — deliberately NEVER a field read
			// off `jsonMessage`. On the direct-SQL path that object IS the client's request body, and
			// this check is the ONLY gate there, since the `sql` branch of chooseOperation is mutually
			// exclusive with its verifyPerms call. Any body field consulted here is therefore a way for
			// a caller to name whichever operation their token scope happens to allow and run arbitrary
			// SQL under it.
			//
			// A job's re-parse would otherwise land here with the nested search_operation, whose
			// `operation` is the inner `sql`; the job worker supplies the real one out of async context
			// instead (operationAuthorizationState), which a request cannot set.
			apiOperation ?? jsonMessage.operation
		);
	} catch (e) {
		throw e;
	}
	if (verifyResult) {
		return verifyResult;
	}
	// Only after a pass: this flag is what processAST trusts to skip the gate, so a denied AST
	// carrying it would read as already authorized.
	parsedSqlObject.permissions_checked = true;
	return null;
}

function statementVariant(statement: unknown, trimmedSql: string): string {
	// EXPLAIN wraps a Select/Insert/Update/Delete AST node; keep it out of the executable variants so
	// legacy/auto cannot execute an EXPLAIN DELETE/UPDATE/INSERT as a real statement.
	if (statement && (statement as { explain?: boolean }).explain) return 'explain';
	if (statement instanceof sqlAst.Select) {
		// `VALUE OF SELECT` and its siblings return a scalar or object, not rows: keep their first-word variant
		// (`value`...), which export admission and evaluation refuse, rather than admitting them as a `select`.
		const firstWord = (
			trimmedSql.replace(/^(?:\s+|--[^\r\n]*|\/\*[\s\S]*?\*\/|\()+/, '').match(/^[A-Za-z_]+/)?.[0] ?? ''
		).toLowerCase();
		if ((statement as { modifier?: string }).modifier && firstWord !== terms.VALID_SQL_OPS_ENUM.SELECT)
			return firstWord;
		return terms.VALID_SQL_OPS_ENUM.SELECT;
	}
	if (statement instanceof sqlAst.Insert) return terms.VALID_SQL_OPS_ENUM.INSERT;
	if (statement instanceof sqlAst.Update) return terms.VALID_SQL_OPS_ENUM.UPDATE;
	if (statement instanceof sqlAst.Delete) return terms.VALID_SQL_OPS_ENUM.DELETE;
	return trimmedSql.split(/\s+/)[0].toLowerCase();
}

export function convertSQLToAST(sql: string) {
	let astResponse = new ParsedSQLObject();
	if (!sql) {
		throw handleHDBError(
			new Error(),
			"The 'sql' parameter is missing from the request body",
			HTTP_STATUS_CODES.BAD_REQUEST
		);
	}
	try {
		let trimmedSql = sql.trim();
		let ast = parse(trimmedSql);
		let variant = statementVariant(ast.statements[0], trimmedSql);
		astResponse.ast = ast;
		astResponse.variant = variant;
	} catch (e) {
		let splitError = e.message.split('\n');
		if (splitError[1]) {
			throw handleHDBError(
				e,
				`Invalid SQL at: ${splitError[1]}. Please ensure your SQL is valid. Try adding backticks to reserved words and schema table references.`,
				HTTP_STATUS_CODES.BAD_REQUEST
			);
		} else {
			throw handleHDBError(
				e,
				`We had trouble parsing your request. Please ensure your SQL is valid. Try adding backticks to reserved words and schema table references.`,
				HTTP_STATUS_CODES.BAD_REQUEST
			);
		}
	}

	return astResponse;
}

export function processAST(jsonMessage: any, parsedSqlObject: any, callback: any) {
	try {
		let sqlFunction = nullFunction;

		// Trusted bypass is dispatch/async-context state (set by chooseOperation's caller via
		// runWithOperationAuthorizationBypass), never body state — jsonMessage.bypass_auth is
		// caller-controlled and is stripped before operation code sees it (see
		// server/serverHelpers/serverHandlers.js and components/mcp/tools/operations.ts).
		if (!parsedSqlObject.permissions_checked) {
			const authorizationState = getOperationAuthorizationState();
			if (authorizationState?.bypassAuth !== true) {
				let permissionsCheck = checkASTPermissions(jsonMessage, parsedSqlObject, authorizationState?.apiOperation);
				// A denial is a PermissionResponseObject, which has no `length`.
				if (permissionsCheck) {
					// Logged here because this is the last place the reason exists: evaluateSQL drops the
					// second callback argument, so a job worker records only the bare status.
					logger.warn('SQL statement refused by AST permission check:', permissionsCheck);
					return callback(UNAUTHORIZED_RESPONSE, permissionsCheck);
				}
			}
		}

		let statement = {
			statement: parsedSqlObject.ast.statements[0],
			hdb_user: jsonMessage.hdb_user,
		};

		switch (parsedSqlObject.variant) {
			case terms.VALID_SQL_OPS_ENUM.SELECT:
				sqlFunction = sqlSelect;
				break;
			case terms.VALID_SQL_OPS_ENUM.INSERT:
				//TODO add validator for insert, need to make sure columns are specified
				sqlFunction = convertInsert;
				break;
			case terms.VALID_SQL_OPS_ENUM.UPDATE:
				sqlFunction = cbUpdateUpdate;
				break;
			case terms.VALID_SQL_OPS_ENUM.DELETE:
				sqlFunction = cbDeleteTranslator;
				break;
			default:
				throw new Error(`unsupported SQL type ${parsedSqlObject.variant} in SQL: ${jsonMessage}`);
		}

		sqlEngineRouter.route(
			{
				variant: parsedSqlObject.variant,
				jsonMessage,
				statement,
				legacy: (legacyStatement, legacyCallback) => {
					try {
						if (sqlFunction === convertInsert) {
							const unsupported = unsupportedInsertForm(parsedSqlObject.ast.statements[0]);
							if (unsupported) throw new ClientError(unsupported);
						}
						assertLegacySqlText(parsedSqlObject.ast.statements[0]);
					} catch (err) {
						return legacyCallback(err);
					}
					sqlFunction(legacyStatement, legacyCallback);
				},
			},
			(err, data) => {
				if (err) {
					callback(err);
					return;
				}
				callback(null, data);
			}
		);
	} catch (e) {
		return callback(e);
	}
}

function nullFunction(sql, callback) {
	logger.info(sql);
	callback('unknown sql statement');
}

function unsupportedInsertForm(statement): string | undefined {
	if (statement.select) return 'INSERT … SELECT is not supported';
	if (statement.setcolumns) return 'INSERT … SET is not supported';
	if (statement.default) return 'INSERT … DEFAULT VALUES is not supported';
	if (!Array.isArray(statement.columns)) return 'INSERT requires an explicit column list';
	if (!Array.isArray(statement.values)) return 'INSERT requires a VALUES list';
	if (!statement.values.every(Array.isArray)) return 'INSERT VALUES rows must be parenthesized lists';
}

function convertInsert({ statement, hdb_user }, callback) {
	let schemaTable = statement.into;
	let insertObject: any = {
		schema: schemaTable.databaseid,
		table: schemaTable.tableid,
		operation: 'insert',
		hdb_user,
	};

	let columns = statement.columns.map((column) => column.columnid);

	try {
		insertObject.records = createDataObjects(columns, statement.values);
	} catch (e) {
		return callback(e);
	}

	cbInsertInsert(insertObject, (err, res) => {
		if (err) {
			return callback(err);
		}

		try {
			// We do not want the API returning the new attributes property.
			delete res.new_attributes;
			delete res.txn_time;
		} catch (deleteErr) {
			logger.error(`Error delete new_attributes from insert response: ${deleteErr}`);
		}

		callback(null, res);
	});
}

function createDataObjects(columns, values) {
	try {
		return values.map((valueObjects) => {
			//compare number of values to number of columns, if no match throw error
			if (columns.length !== valueObjects.length) {
				throw 'number of values do not match number of columns in insert';
			}
			let record = {};
			//make sure none of the value entries have a columnid
			valueObjects.forEach((value, x) => {
				if (value.columnid) {
					throw 'cannot use a column in insert value';
				}

				if (isLiteralData(value)) {
					record[columns[x]] = value.value;
				} else {
					record[columns[x]] = memoryEngine.compile(`SELECT ${value.toString()} AS [${terms.FUNC_VAL}] FROM ?`);
				}
			});

			return record;
		});
	} catch (err) {
		if (err instanceof ClientError) throw err;
		logger.error(err);
		throw new Error(SQL_INSERT_ERROR_MSG);
	}
}
