'use strict';

import difference from 'lodash/difference.js';
import pullAt from 'lodash/pullAt.js';
import uniqBy from 'lodash/uniqBy.js';
import * as memoryEngine from '../sqlTranslator/memoryEngine/index.ts';
import * as sqlAst from '../sqlTranslator/parser/ast.ts';
import { tokenize } from '../sqlTranslator/parser/lexer.ts';
import { generatedName, isLiteralData } from '../sqlTranslator/legacySqlText.ts';
import { astNodes } from '../sqlTranslator/sql_statement_bucket.ts';
import clone from 'clone';
import RecursiveIterator from 'recursive-iterator';
import log from '../utility/logging/harper_logger.ts';
import * as commonUtils from '../utility/common_utils.ts';
import harperBridge from './harperBridge/harperBridge.ts';
import * as hdbTerms from '../utility/hdbTerms.ts';
import {
	AccessViolation,
	ClientError,
	DatabaseClosingError,
	DatabaseShardingHeldError,
	hdbErrors,
	ServerError,
} from '../utility/errors/hdbError.ts';
import { getDatabases } from '../resources/databases.ts';
import { relatedRecordData } from '../resources/Table.ts';
import { EventLoopBudget } from '../utility/eventLoopBudget.ts';

const WHERE_CLAUSE_IS_NULL = 'IS NULL';
const SEARCH_ERROR_MSG = 'There was a problem performing this search. Please check the logs and try again.';
const JAVASCRIPT_EXPRESSIONS_UNSUPPORTED = 'JavaScript expressions are not supported in SQL';

function isRefusal(error: unknown): boolean {
	return (
		error instanceof AccessViolation ||
		error instanceof ClientError ||
		error instanceof DatabaseShardingHeldError ||
		(error instanceof DatabaseClosingError && error.code === 'DATABASE_SHARDING_BLOCKED')
	);
}

function assertNoJavaScript(root: unknown): void {
	for (const node of astNodes(root)) {
		if (node instanceof sqlAst.JavaScript) {
			throw new ClientError(JAVASCRIPT_EXPRESSIONS_UNSUPPORTED);
		}
	}
}

interface SearchObject {
	schema: string;
	table: string;
	get_attributes: string[];
	hdb_user: any;
	attribute?: string;
	value?: any;
	hash_values?: any[];
}

interface SelectAST {
	where?: any;
	columns?: any[];
	from?: any[];
	joins?: any[];
	order?: any[];
	group?: any[];
	limit?: any;
	offset?: any;
	distinct?: boolean;
	distinctOn?: any[];
	toString(): string;
}

function isNotLiteralData(operand: any): boolean {
	if (Array.isArray(operand)) return operand.some(isNotLiteralData);
	return operand !== null && typeof operand === 'object' && 'value' in operand && !isLiteralData(operand);
}

class SQLSearch {
	statement: SelectAST;
	columns: Record<string, any[]>;
	all_table_attributes: any[];
	fetch_attributes: any[];
	exact_search_values: Record<string, { ignore: boolean; values: Set<any> }>;
	comparator_search_values: Record<string, { ignore: boolean; comparators: any[] }>;
	tables: { databaseid: string; tableid: string; as: string }[];
	data: Record<string, any>;
	has_aggregator: boolean;
	has_ordinal: boolean;
	has_outer_join: boolean;
	hdb_user: any;
	budget = new EventLoopBudget();
	/**
	 * Constructor for FileSearch class
	 *
	 * @param statement - the AST for the SQL SELECT to process
	 * @param attributes - all attributes that are part of the schema for the tables in select
	 */
	constructor(statement, attributes, hdbUser?) {
		if (commonUtils.isEmpty(statement)) {
			log.error('AST statement for SQL select process cannot be empty');
			throw 'statement cannot be null';
		}

		assertNoJavaScript(statement);

		this.statement = statement;
		this.hdb_user = hdbUser;
		//this is every attribute that we need to pull data for
		this.columns = {};

		this.all_table_attributes = attributes;

		this.fetch_attributes = [];
		this.exact_search_values = {};
		this.comparator_search_values = {};
		this.tables = [];

		this.data = Object.create(null);

		this.has_aggregator = false;
		this.has_ordinal = false;
		this.has_outer_join = false;

		this._getColumns();
		this._getTables();
		this._conditionsToFetchAttributeValues();
		this._setAliasesForColumns();
		commonUtils.backtickASTSchemaItems(this.statement);
	}

	/**
	 * Starting point function to execute the search
	 * @returns {Promise<results|finalResults[]|Array>}
	 */
	async search() {
		let searchResults = undefined;
		try {
			let emptySqlResults = await this._checkEmptySQL();
			if (!commonUtils.isEmptyOrZeroLength(emptySqlResults)) {
				log.trace('No results returned from checkEmptySQL SQLSearch method.');
				return emptySqlResults;
			}
		} catch (err) {
			if (isRefusal(err)) throw err;
			log.error('Error thrown from checkEmptySQL in SQLSearch class method search.');
			log.error(err);
			throw new Error(SEARCH_ERROR_MSG);
		}

		try {
			// Search for fetch attribute values and consolidate them into this.data[table].__mergedData property
			const simpleQueryResults = await this._getFetchAttributeValues();
			if (simpleQueryResults) {
				return simpleQueryResults;
			}
		} catch (err) {
			if (isRefusal(err)) throw err;
			log.error('Error thrown from getFetchAttributeValues in SQLSearch class method search.');
			log.error(err);
			throw new Error(SEARCH_ERROR_MSG);
		}

		// In the instance of null data this.data would not have schema/table defined or created as there is no data backing up what would sit in data.
		if (Object.keys(this.data).length === 0) {
			log.trace('SQLSearch class field: "data" is empty.');
			return [];
		}

		let joinResults;
		try {
			// Consolidate initial data required for first pass of sql join - narrows list of hash ids for second pass to collect all data resulting from sql request
			joinResults = await this._processJoins();
		} catch (err) {
			if (isRefusal(err)) throw err;
			log.error('Error thrown from processJoins in SQLSearch class method search.');
			log.error(err);
			throw new Error(SEARCH_ERROR_MSG);
		}

		try {
			// Decide the most efficient way to make the second/final pass for collecting all additional data needed for sql request
			await this._getFinalAttributeData(joinResults.existing_attributes, joinResults.joined_length);
		} catch (err) {
			if (isRefusal(err)) throw err;
			log.error('Error thrown from getFinalAttributeData in SQLSearch class method search.');
			log.error(err);
			throw new Error(SEARCH_ERROR_MSG);
		}

		try {
			searchResults = await this._finalSQL();
			return searchResults;
		} catch (err) {
			if (isRefusal(err)) throw err;
			log.error('Error thrown from finalSQL in SQLSearch class method search.');
			log.error(err);
			throw new Error(SEARCH_ERROR_MSG);
		}
	}

	/**
	 * Gets the raw column from each section of the statement and puts them in a map
	 * @private
	 */
	_getColumns() {
		let iterator = new RecursiveIterator(this.statement);
		for (let { node, path } of iterator) {
			if (node && node.columnid) {
				if (!this.columns[path[0]]) {
					this.columns[path[0]] = [];
				}
				this.columns[path[0]].push(clone(node));
			}
		}
	}

	/**
	 * Extracts the table info from the attributes
	 * @private
	 */
	_getTables() {
		let tbls = [];
		this.all_table_attributes.forEach((attribute) => {
			tbls.push(attribute.table);
		});

		this.tables = uniqBy(tbls, (tbl) => [tbl.databaseid, tbl.tableid, tbl.as].join());
		this.tables.forEach((table) => {
			const schemaTable = `${table.databaseid}_${table.as ? table.as : table.tableid}`;
			this.data[schemaTable] = {};
			const tableClass = getDatabases()[table.databaseid][table.tableid];
			this.data[schemaTable].__hashName = tableClass.primaryKey;
			// The in-memory engine evaluates what it reads, so a non-super caller's related records reach it as data
			if (tableClass.hasRelationships && this.hdb_user && !this.hdb_user.role?.permission?.super_user)
				this.data[schemaTable].__relationshipColumns = new Set(
					Object.keys(tableClass.propertyResolvers).filter(
						(name) => tableClass.propertyResolvers[name]?.definition?.tableClass
					)
				);
			this.data[schemaTable].__mergedData = Object.create(null);
			this.data[schemaTable].__mergedAttributes = [];
			this.data[schemaTable].__mergedAttrMap = Object.create(null);
		});
	}

	/**
	 * Iterates the where AST with the goal of finding exact values to match directly on. Matching on values allows us to skip parsing an index
	 * If a condition has a columnid, and op of '=' or 'IN' and only is comparing to raw values we will limit the column to the raw value match.
	 * If a column condition does not have these criteria or another condition for the same column does not adhere to the criteria then we ignore it for exact matching.
	 * @private
	 */
	_conditionsToFetchAttributeValues() {
		//TODO - CORE-1095 - update how WHERE clause value that include escaped characters is used to do initial
		// searchByValue query - this value is set to this.exact_search_values in this method
		if (commonUtils.isEmpty(this.statement.where)) {
			log.trace('AST "where" statement is empty.');
			return;
		}

		//if there is an OR in the where clause we will not perform exact match search on attributes as it ends up excluding values incorrectly.
		let totalIgnore = false;

		//check for OR statement (see not above) and update numeric hash values set as strings in the statement to evaluate the table data
		// correctly as numbers in alasql which evaluates based on data types
		for (let { node } of new RecursiveIterator(this.statement.where)) {
			if (node && node.op && node.op === 'OR') {
				totalIgnore = true;
			}
			if (!commonUtils.isEmpty(node) && node.right) {
				if (commonUtils.isNotEmptyAndHasValue(node.right.value)) {
					const whereVal = commonUtils.autoCast(node.right.value);
					if ([true, false].indexOf(whereVal) >= 0) {
						node.right = new sqlAst.LogicValue({ value: whereVal });
					}
				} else if (Array.isArray(node.right)) {
					node.right.forEach((col, i) => {
						const whereVal = commonUtils.autoCast(col.value);
						if ([true, false].indexOf(whereVal) >= 0) {
							node.right[i] = new sqlAst.LogicValue({ value: whereVal });
						} else if (col instanceof sqlAst.StringValue && commonUtils.autoCasterIsNumberCheck(whereVal.toString())) {
							node.right[i] = new sqlAst.NumValue({ value: whereVal });
						}
					});
				}
			}
		}

		if (totalIgnore) {
			log.trace('Where clause contains "OR", exact match search not performed on attributes.');
			return;
		}

		// the narrowing maps are keyed by physical table, not alias, so in a self-join one occurrence's restriction would narrow the other
		for (let i = 1; i < this.tables.length; i++) {
			for (let j = 0; j < i; j++) {
				if (
					this.tables[i].databaseid === this.tables[j].databaseid &&
					this.tables[i].tableid === this.tables[j].tableid
				) {
					log.trace('Where clause joins a table to itself, exact match search not performed on attributes.');
					return;
				}
			}
		}

		// only a top-level AND conjunct holds for every result row; a predicate under NOT or inside any other expression must see every row
		const conjuncts = [this.statement.where.expression];
		while (conjuncts.length > 0) {
			const node = conjuncts.pop();
			if (node instanceof sqlAst.Op && node.op === 'AND') {
				conjuncts.push(node.right, node.left);
				continue;
			}
			// AlaSQL parses parentheses as a UniOp with no op
			if (node instanceof sqlAst.UniOp && node.op === undefined) {
				conjuncts.push(node.right);
				continue;
			}
			if (node && node.left && node.right && (node.left.columnid || node.right.value) && node.op) {
				if (isNotLiteralData(node.left) || isNotLiteralData(node.right)) continue;
				let values = new Set();
				let column = node.left.columnid ? node.left : node.right;
				let foundColumn = this._findColumn(column);
				if (!foundColumn) {
					continue;
				}
				//Specifically a slash delimited string for consistency
				let attributeKey = [foundColumn.table.databaseid, foundColumn.table.tableid, foundColumn.attribute].join('/');

				// Check for value range search first
				if (!commonUtils.isEmpty(hdbTerms.VALUE_SEARCH_COMPARATORS_REVERSE_LOOKUP[node.op])) {
					if (commonUtils.isEmpty(this.comparator_search_values[attributeKey])) {
						this.comparator_search_values[attributeKey] = {
							ignore: false,
							comparators: [],
						};
					}

					if (!this.comparator_search_values[attributeKey].ignore) {
						if (
							commonUtils.isEmptyOrZeroLength(node.left.columnid) ||
							commonUtils.isEmptyOrZeroLength(node.right.value)
						) {
							this.comparator_search_values[attributeKey].ignore = true;
							this.comparator_search_values[attributeKey].comparators = [];
							continue;
						}

						this.comparator_search_values[attributeKey].comparators.push({
							attribute: node.left.columnid,
							operation: node.op,
							value: node.right.value,
						});
					}
					continue;
				}

				if (commonUtils.isEmpty(this.exact_search_values[attributeKey])) {
					this.exact_search_values[attributeKey] = {
						ignore: false,
						values: new Set(),
					};
				}

				if (!this.exact_search_values[attributeKey].ignore) {
					let ignore = false;

					switch (node.op) {
						case '=':
							if (!commonUtils.isEmpty(node.right.value) || !commonUtils.isEmpty(node.left.value)) {
								values.add(!commonUtils.isEmpty(node.right.value) ? node.right.value : node.left.value);
							} else {
								ignore = true;
							}
							break;
						case 'IN':
							let inArray = Array.isArray(node.right) ? node.right : node.left;

							for (let x = 0; x < inArray.length; x++) {
								if (inArray[x].value) {
									values.add(inArray[x].value);
								} else {
									ignore = true;
									break;
								}
							}
							break;
						default:
							ignore = true;
							break;
					}
					this.exact_search_values[attributeKey].ignore = ignore;

					//if we are ignoring the column for exact matches we clear out it's values to match later
					if (ignore) {
						this.exact_search_values[attributeKey].values = new Set();
					} else {
						this.exact_search_values[attributeKey].values = new Set([
							...this.exact_search_values[attributeKey].values,
							...values,
						]);
					}
				}
			}
		}
	}

	/**
	 * Iterates the columns in the AST and assigns an alias to each column if one does not exist.  This is necessary to ensure
	 * that the final result returned from alasql include the correct column header
	 * @private
	 */
	_setAliasesForColumns() {
		//this scenario is reached by doing a select with only calculations and, therefore, this step can be skipped.
		if (
			commonUtils.isEmptyOrZeroLength(this.all_table_attributes) &&
			commonUtils.isEmptyOrZeroLength(this.statement.from) &&
			commonUtils.isEmptyOrZeroLength(this.columns.columns)
		) {
			return;
		}
		let wildcardIndexes = [];
		let dupAttrCount = {};
		this.statement.columns.forEach((col, index) => {
			if (col.columnid === '*') {
				wildcardIndexes.push(index);
				return;
			}

			// An aggregate nested in an expression combines rows as much as a top-level one
			if (!this.has_aggregator && !(col instanceof sqlAst.Column)) {
				for (const node of astNodes(col)) {
					if (node instanceof sqlAst.AggrValue) {
						this.has_aggregator = true;
						break;
					}
				}
			}

			if (!col.aggregatorid && !col.funcid) {
				col.as_orig = col.as ? col.as : col.columnid;
				if (this.statement.joins) {
					if (dupAttrCount[col.as_orig] >= 0) {
						const attrCount = dupAttrCount[col.as_orig] + 1;
						col.as = `[${col.as_orig + attrCount}]`;
						dupAttrCount[col.as_orig] = attrCount;
					} else {
						col.as = `[${col.as_orig}]`;
						dupAttrCount[col.as_orig] = 0;
					}
				} else {
					col.as = `[${col.as_orig}]`;
				}
			}

			if (!col.aggregatorid && col.funcid && col.args) {
				col.as_orig = col.as ? col.as : col.toString().replace(/'/g, '"');
				col.as = `[${col.as_orig}]`;
			}

			if (col.aggregatorid && col.expression.columnid !== '*') {
				col.as_orig = col.as
					? col.as
					: col.expression.tableid
						? `${col.aggregatorid}(${col.expression.tableid}.${col.expression.columnid})`
						: `${col.aggregatorid}(${col.expression.columnid})`;
				col.as = `[${col.as_orig}]`;
			}
		});

		if (this.statement.columns.length > 1 && wildcardIndexes.length > 0) {
			pullAt(this.statement.columns, wildcardIndexes);
		}
	}

	/**
	 * Searches the attributes for the matching column based on attribute & table name/alias
	 *
	 * @param column - the column to search for
	 * @returns {foundColumns}
	 * @private
	 */
	_findColumn(column) {
		//look to see if this attribute exists on one of the tables we are selecting from
		let foundColumns = this.all_table_attributes.filter((attribute) => {
			if (column.columnid_orig && column.tableid_orig) {
				return (
					(attribute.table.as === column.tableid_orig || attribute.table.tableid === column.tableid_orig) &&
					attribute.attribute === column.columnid_orig
				);
			}

			if (column.tableid) {
				return (
					(attribute.table.as === column.tableid || attribute.table.tableid === column.tableid) &&
					attribute.attribute === column.columnid
				);
			}

			const colName = column.columnid_orig ? column.columnid_orig : column.columnid;
			return attribute.attribute === colName;
		});

		//this is to handle aliases.  if we did not find the actual column we look at the aliases in the select columns and then return the matching column from allTableAttrs, if it exists
		if (commonUtils.isEmptyOrZeroLength(foundColumns)) {
			const foundAlias = this.columns.columns.filter((selectColumn) =>
				selectColumn.as ? column.columnid === selectColumn.as : false
			);
			if (!commonUtils.isEmptyOrZeroLength(foundAlias)) {
				foundColumns = this.all_table_attributes.filter(
					(col) =>
						col.attribute === foundAlias[0].columnid &&
						foundAlias[0].tableid &&
						foundAlias[0].tableid === (col.table.as ? col.table.as : col.table.tableid)
				);
			}
		}

		return foundColumns[0];
	}

	/**
	 * This function check to see if there is no from and no columns, or the table has been created but no data has been entered yet
	 * if there are not then this is a SELECT used to solely perform a calculation such as SELECT 2*4, or SELECT SQRT(4)
	 * @returns {Promise<[]>}
	 * @private
	 */
	async _checkEmptySQL() {
		let results = [];
		//the scenario that allows this to occur is the table has been created but no data has been entered yet, in this case we return an empty array
		if (
			commonUtils.isEmptyOrZeroLength(this.all_table_attributes) &&
			!commonUtils.isEmptyOrZeroLength(this.columns.columns)
		) {
			//purpose of this is to break out of the waterfall but return an empty array
			return results;
		} else if (
			commonUtils.isEmptyOrZeroLength(this.all_table_attributes) &&
			commonUtils.isEmptyOrZeroLength(this.statement.from)
		) {
			//this scenario is reached by doing a select with only calculations
			try {
				let sql = this._buildSQL(false);
				results = memoryEngine.query(sql);
			} catch (e) {
				if (e instanceof ClientError) throw e;
				log.error('Error thrown from the in-memory SQL engine in SQLSearch class method checkEmptySQL.');
				log.error(e);
				throw new Error('There was a problem with the SQL statement');
			}
		}
		return results;
	}

	/**
	 * Iterates an ast segment columns and returns the found column.  Typically fetch columns are columns specified in a
	 * join, where, or orderby clause.
	 * @param segmentAttributes
	 * @private
	 */
	_addFetchColumns(segmentAttributes) {
		if (segmentAttributes && segmentAttributes.length > 0) {
			segmentAttributes.forEach((attribute) => {
				let found = this._findColumn(attribute);
				if (found) {
					this.fetch_attributes.push(clone(found));
				}
			});
		}
	}

	/**
	 * Adds new attribute metadata for the specified table to enable more easily accessing/adding/updating row data being built out
	 * @param schemaTable <String> the table to add the metadata to
	 * @param attr <String> the attribute to add to the table row metadata
	 * @private
	 */
	_addColumnToMergedAttributes(schemaTable, attr) {
		this.data[schemaTable].__mergedAttributes.push(attr);
		this.data[schemaTable].__mergedAttrMap[attr] = this.data[schemaTable].__mergedAttributes.length - 1;
	}

	/**
	 * Adds the hash attribute to the specified table - this is similar to the above but unique for hash attributes because we always
	 * add hash keys to the first index position in the table metadata and do not need to add it to the `__mergedAttrMap`
	 * @param schemaTable <String> the table to add the metadata to
	 * @param hashValue <String> the hash key to add to the table row metadata
	 * @private
	 */
	_setMergedHashAttribute(schemaTable, hashValue) {
		this.data[schemaTable].__mergedData[hashValue].splice(0, 1, hashValue);
	}

	/**
	 * Updates the table row data for a specific hash value
	 * @param schemaTable <String> the table to update the hash value row in
	 * @param hashValue <String> the hash value to update an attr for
	 * @param attr <String> the attr to update in the table row
	 * @param updateValue <String> the value to update in the table row
	 * @private
	 */
	_updateMergedAttribute(schemaTable, hashValue, attr, updateValue) {
		const attrIndex = this.data[schemaTable].__mergedAttrMap[attr];
		this.data[schemaTable].__mergedData[hashValue].splice(
			attrIndex,
			1,
			this._fetchedValue(schemaTable, attr, updateValue)
		);
	}

	_fetchedValue(schemaTable, attr, value) {
		const relationshipColumns = this.data[schemaTable].__relationshipColumns;
		return relationshipColumns !== undefined && relationshipColumns.has(attr) ? relatedRecordData(value) : value;
	}

	/**
	 * Gets all values for the where, join, & order by attributes and converts the raw indexed data into individual
	 * rows by hash attribute consolidated based on tables. If the SQL statement is a simple SELECT query, this method
	 * will return the results from that select and bypass the additional alasql steps.
	 * @returns {Promise<void>}
	 * @private
	 */
	async _getFetchAttributeValues() {
		//If there are no columns in the AST at this point, it means that this query was a select * on a table that the
		// user had read access to but has no access to read any of the attributes so we just return empty results.
		if (commonUtils.isEmptyOrZeroLength(Object.keys(this.columns))) {
			return [];
		}
		//get all unique attributes
		this._addFetchColumns(this.columns.joins);

		let whereString = null;
		try {
			whereString = this.statement.where ? this.statement.where.toString() : '';
		} catch (err) {
			if (err instanceof ClientError) throw err;
			throw new Error('Could not generate proper where clause');
		}
		if (this.columns.where) {
			this._addFetchColumns(this.columns.where);
		}

		const simpleSelectQuery = this._isSimpleSelect();
		if (simpleSelectQuery) {
			this._addFetchColumns(this.columns.columns);
		} else if (
			// @ts-expect-error the bitwise or '|' is intentionally used because I want both conditions checked regardless of whether the left condition is false
			(!this.columns.where && this.fetch_attributes.length === 0) |
			(whereString.indexOf(WHERE_CLAUSE_IS_NULL) > -1)
		) {
			//get unique ids of tables if there is no join or the where is performing an is null check
			this.tables.forEach((table) => {
				let hash_attribute = {
					columnid: getDatabases()[table.databaseid][table.tableid].primaryKey,
					tableid: table.tableid,
				};
				this._addFetchColumns([hash_attribute]);
			});
		}

		if (this.statement.order) {
			this._updateOrderByToAliases();
			this._addNonAggregatorsToFetchColumns();
		}

		// do we need this uniqueby, could just use object as map
		this.fetch_attributes = uniqBy(this.fetch_attributes, (attribute) =>
			[
				attribute.table.databaseid,
				attribute.table.as ? attribute.table.as : attribute.table.tableid,
				attribute.attribute,
			].join()
		);

		if (simpleSelectQuery) {
			return await this._simpleSQLQuery();
		}

		// create a template for each table row to ensure each row has a null value for attrs not returned in the search
		const fetchAttrRowTemplates = this.fetch_attributes.reduce((acc, attr) => {
			const schemaTable = `${attr.table.databaseid}_${attr.table.as ? attr.table.as : attr.table.tableid}`;
			const hashName = this.data[schemaTable].__hashName;

			if (!acc[schemaTable]) {
				acc[schemaTable] = [];
				acc[schemaTable].push(null);
				this._addColumnToMergedAttributes(schemaTable, hashName);
			}

			if (attr.attribute !== hashName) {
				acc[schemaTable].push(null);
				this._addColumnToMergedAttributes(schemaTable, attr.attribute);
			}

			return acc;
		}, Object.create(null));

		for (const attribute of this.fetch_attributes) {
			const schemaTable = `${attribute.table.databaseid}_${
				attribute.table.as ? attribute.table.as : attribute.table.tableid
			}`;
			let hashName = this.data[schemaTable].__hashName;

			let searchObject: SearchObject = {
				schema: attribute.table.databaseid,
				table: attribute.table.tableid,
				get_attributes: [attribute.attribute],
				hdb_user: this.hdb_user,
			};
			let isHash = false;
			//Specifically a slash delimited string for consistency
			let objectPath = [attribute.table.databaseid, attribute.table.tableid, attribute.attribute].join('/');

			//check if this attribute is the hash attribute for a table, if it is we need to read the files from the __hdhHash
			// folder, otherwise pull from the value index
			if (attribute.attribute === hashName) {
				isHash = true;
			}

			// if there exact match values for this attribute we just assign them to the attribute, otherwise we pull the
			// index to get all values.  This query will test the if statement below
			// "sql":"select weightLbs, age, ownerName from dev.dog where ownerName = 'Kyle'"
			if (
				!commonUtils.isEmpty(this.exact_search_values[objectPath]) &&
				!this.exact_search_values[objectPath].ignore &&
				!commonUtils.isEmptyOrZeroLength(this.exact_search_values[objectPath].values)
			) {
				if (isHash) {
					try {
						searchObject.hash_values = Array.from(this.exact_search_values[objectPath].values);
						const attributeValues = await harperBridge.getDataByHash(searchObject, true);

						for (const hashVal of searchObject.hash_values) {
							const pause = this.budget.pause();
							if (pause) await pause;
							if (attributeValues.get(hashVal) && !this.data[schemaTable].__mergedData[hashVal]) {
								this.data[schemaTable].__mergedData[hashVal] = [...fetchAttrRowTemplates[schemaTable]];
								this._setMergedHashAttribute(schemaTable, hashVal);
							}
						}
					} catch (err) {
						if (isRefusal(err)) throw err;
						log.error(
							'Error thrown from getDataByHash function in SQLSearch class method getFetchAttributeValues exact match.'
						);
						log.error(err);
						throw new Error(SEARCH_ERROR_MSG);
					}
				} else {
					try {
						searchObject.attribute = attribute.attribute;
						await Promise.all(
							Array.from(this.exact_search_values[objectPath].values).map(async (value) => {
								let exactSearchObject = { ...searchObject };
								exactSearchObject.value = value;
								const attributeValues = await harperBridge.getDataByValue(exactSearchObject);

								for (const [hashVal, record] of attributeValues) {
									if (!this.data[schemaTable].__mergedData[hashVal]) {
										this.data[schemaTable].__mergedData[hashVal] = [...fetchAttrRowTemplates[schemaTable]];
										this._updateMergedAttribute(schemaTable, hashVal, attribute.attribute, record[attribute.attribute]);
										this._setMergedHashAttribute(schemaTable, hashVal);
									} else {
										this._updateMergedAttribute(schemaTable, hashVal, attribute.attribute, record[attribute.attribute]);
									}
								}
							})
						);
					} catch (err) {
						if (isRefusal(err)) throw err;
						log.error(
							'Error thrown from getDataByValue function in SQLSearch class method getFetchAttributeValues exact match.'
						);
						log.error(err);
						throw new Error(SEARCH_ERROR_MSG);
					}
				}
			} else if (
				!commonUtils.isEmpty(this.comparator_search_values[objectPath]) &&
				!this.comparator_search_values[objectPath].ignore &&
				!commonUtils.isEmptyOrZeroLength(this.comparator_search_values[objectPath].comparators)
			) {
				try {
					const searchValueComparators = this.comparator_search_values[objectPath].comparators;
					for (let i = 0, len = searchValueComparators.length; i < len; i++) {
						const comp = searchValueComparators[i];
						searchObject.attribute = comp.attribute;
						searchObject.value = comp.value;
						const matchingData = await harperBridge.getDataByValue(searchObject, comp.operation);

						if (isHash) {
							for (const [hashVal] of matchingData) {
								const pause = this.budget.pause();
								if (pause) await pause;
								if (!this.data[schemaTable].__mergedData[hashVal]) {
									this.data[schemaTable].__mergedData[hashVal] = [...fetchAttrRowTemplates[schemaTable]];
									this._setMergedHashAttribute(schemaTable, hashVal);
								}
							}
						} else {
							for (const [hashVal, record] of matchingData) {
								const pause = this.budget.pause();
								if (pause) await pause;
								if (!this.data[schemaTable].__mergedData[hashVal]) {
									this.data[schemaTable].__mergedData[hashVal] = [...fetchAttrRowTemplates[schemaTable]];
									this._updateMergedAttribute(schemaTable, hashVal, attribute.attribute, record[attribute.attribute]);
									this._setMergedHashAttribute(schemaTable, hashVal);
								} else {
									this._updateMergedAttribute(schemaTable, hashVal, attribute.attribute, record[attribute.attribute]);
								}
							}
						}
					}
				} catch (err) {
					if (isRefusal(err)) throw err;
					log.error(
						'Error thrown from getDataByValue function in SQLSearch class method getFetchAttributeValues comparator search values.'
					);
					log.error(err);
					throw new Error(SEARCH_ERROR_MSG);
				}
			} else {
				try {
					searchObject.attribute = attribute.attribute;
					searchObject.value = '*';
					const matchingData = await harperBridge.getDataByValue(searchObject);

					if (isHash) {
						for (const [hashVal] of matchingData) {
							const pause = this.budget.pause();
							if (pause) await pause;
							if (!this.data[schemaTable].__mergedData[hashVal]) {
								this.data[schemaTable].__mergedData[hashVal] = [...fetchAttrRowTemplates[schemaTable]];
								this._setMergedHashAttribute(schemaTable, hashVal);
							}
						}
					} else {
						for (const [hashVal, record] of matchingData) {
							const pause = this.budget.pause();
							if (pause) await pause;
							if (!this.data[schemaTable].__mergedData[hashVal]) {
								this.data[schemaTable].__mergedData[hashVal] = [...fetchAttrRowTemplates[schemaTable]];
								this._updateMergedAttribute(schemaTable, hashVal, attribute.attribute, record[attribute.attribute]);
								this._setMergedHashAttribute(schemaTable, hashVal);
							} else {
								this._updateMergedAttribute(schemaTable, hashVal, attribute.attribute, record[attribute.attribute]);
							}
						}
					}
				} catch (err) {
					if (isRefusal(err)) throw err;
					log.error(
						'Error thrown from getDataByValue function in SQLSearch class method getFetchAttributeValues no comparator search values.'
					);
					log.error(err);
					throw new Error(SEARCH_ERROR_MSG);
				}
			}
		}
	}

	/**
	 * Checks if SQL statement only includes basic SELECT columns FROM one table
	 * @returns {boolean} is SQL statement a simple select
	 * @private
	 */
	_isSimpleSelect(): boolean {
		let isSimpleSelect = true;

		if (
			Object.keys(this.statement).length !== 2 ||
			!this.statement.columns ||
			!this.statement.from ||
			this.statement.from.length !== 1
		) {
			isSimpleSelect = false;
			return isSimpleSelect;
		}

		this.statement.columns.forEach((col) => {
			if (!(col instanceof sqlAst.Column)) {
				isSimpleSelect = false;
			}
		});

		return isSimpleSelect;
	}

	/**
	 * Updates the AST order by values to utilize the aliases already set for the corresponding column values.  This is required to
	 * resolve a bug in alasql where column values/references in the order by are not parsed by the library correctly.
	 * @private
	 */
	_updateOrderByToAliases() {
		this.statement.order.forEach((orderBy) => {
			//We don't need to do anything with the alias if the orderby is an aggregator
			if (orderBy.expression.aggregatorid) {
				orderBy.is_aggregator = true;
				this._assertOrderByAggregatesSelected(orderBy.expression);
				return;
			}

			if (orderBy.expression.value) {
				orderBy.is_ordinal = true;
				this.has_ordinal = true;
				return;
			} else {
				orderBy.is_ordinal = false;
			}

			if (!(orderBy.expression instanceof sqlAst.Column)) {
				orderBy.is_computed = true;
				this._bindOrderByAliasOperands(orderBy.expression);
				this._assertOrderByAggregatesSelected(orderBy.expression);
				return;
			}

			let foundColumn = this.statement.columns.filter((col) => {
				const colExpression = col.aggregatorid ? col.expression : col;
				const colAlias = col.aggregatorid ? col.as_orig : colExpression.as_orig;

				if (!orderBy.expression.tableid) {
					return (
						colExpression.columnid_orig === orderBy.expression.columnid_orig ||
						orderBy.expression.columnid_orig === colAlias
					);
				} else {
					return (
						colExpression.columnid_orig === orderBy.expression.columnid_orig &&
						colExpression.tableid_orig === orderBy.expression.tableid_orig
					);
				}
			});

			if (!foundColumn[0]) {
				foundColumn.push(this._findColumn(orderBy.expression));
			}

			let selectColumn = foundColumn[0];

			//These values are used in later steps to help evaluate how best to treat the order by statement in our logic
			orderBy.is_aggregator = !!selectColumn.aggregatorid;
			orderBy.is_computed =
				!orderBy.is_aggregator && Boolean(selectColumn.as) && !(selectColumn instanceof sqlAst.Column);

			if (!selectColumn.as) {
				orderBy.initial_select_column = Object.assign(new sqlAst.Column(), orderBy.expression);
				orderBy.initial_select_column.as = `[${orderBy.expression.columnid_orig}]`;
				orderBy.expression.columnid = `\`${orderBy.expression.columnid_orig}\``;
				return;
			} else if (selectColumn.as && !orderBy.expression.tableid) {
				orderBy.expression.columnid = selectColumn.as_orig;
				orderBy.expression.columnid_orig = selectColumn.as_orig;
				orderBy.expression.toString = () => selectColumn.as;
			} else {
				let aliasExpression = new sqlAst.Column();
				aliasExpression.columnid = selectColumn.as_orig;
				aliasExpression.columnid_orig = selectColumn.as_orig;
				aliasExpression.toString = () => selectColumn.as;
				orderBy.expression = aliasExpression;
			}
			if (!orderBy.is_aggregator && !orderBy.is_computed) {
				orderBy.initial_select_column = Object.assign(new sqlAst.Column(), selectColumn);
			}
		});
	}

	/**
	 * The in-memory engine resolves a select alias only when it is a whole ORDER BY item; an operand inside an
	 * expression reads the source row. A column of the named table wins over an alias, as in `_findColumn`, and a
	 * qualified name can be an alias because `SelectValidator` accepts `t.alias` as one.
	 * @private
	 */
	_bindOrderByAliasOperands(expression) {
		const replacements = [];
		for (const node of astNodes(expression)) {
			for (const key in node) {
				if (!Object.hasOwn(node, key)) continue;
				const operand = node[key];
				if (!(operand instanceof sqlAst.Column)) continue;
				const name = operand.columnid_orig;
				const tableName = operand.tableid_orig;
				const namesColumn = this.all_table_attributes.some(
					(attribute) =>
						attribute.attribute === name &&
						(tableName === undefined || attribute.table.as === tableName || attribute.table.tableid === tableName)
				);
				if (namesColumn) continue;
				const selectColumn = this.statement.columns.find((col) => col.as_orig === name);
				if (selectColumn) replacements.push({ node, key, selectColumn });
			}
		}
		for (const { node, key, selectColumn } of replacements) {
			node[key] = new sqlAst.UniOp({ right: clone(selectColumn) });
		}
	}

	/**
	 * The in-memory engine evaluates an ORDER BY aggregate only when the select list has the same one (it keeps a
	 * HAVING-only aggregate under a name ORDER BY does not look up), so any other would sort on nothing.
	 * @private
	 */
	_assertOrderByAggregatesSelected(expression) {
		const selected = new Set();
		for (const node of astNodes(this.statement.columns)) {
			if (node instanceof sqlAst.AggrValue) selected.add(node.toString());
		}
		for (const node of astNodes(expression)) {
			if (node instanceof sqlAst.AggrValue && !selected.has(node.toString())) {
				throw new ClientError('An aggregate in ORDER BY must also be in the select list');
			}
		}
	}

	_addNonAggregatorsToFetchColumns() {
		this._addFetchColumns(
			this.statement.order
				.filter((ob) => !ob.is_aggregator && !ob.is_ordinal && !ob.is_computed)
				.map((ob) => ob.initial_select_column)
		);
	}

	/**
	 * The first pass may cut rows with LIMIT and OFFSET only when the final pass turns each row it receives into exactly
	 * one output row and sorts by the table columns the first pass sorts by; otherwise a row the final result needs is
	 * gone before the final pass runs.
	 * @private
	 */
	_limitsFirstPass(): boolean {
		// The in-memory engine treats LIMIT 0 as no limit
		return Boolean(
			this.statement.limit?.value &&
			!this.has_aggregator &&
			!this.statement.group &&
			!this.has_ordinal &&
			!this.statement.joins &&
			!this.statement.distinct &&
			!this.statement.distinctOn &&
			!this.statement.order?.some((ob) => ob.is_aggregator || ob.is_computed)
		);
	}

	/**
	 * Takes an initial pass on the data by processing just the joins, conditions and order by.
	 * This allows us to limit the broader select based on just the ids we need based on this pass
	 * @returns {Promise<{existing_attributes: any, joined_length: number}>}
	 * @private
	 */
	async _processJoins(): Promise<{ existing_attributes: any; joined_length: number }> {
		let tableData = [];
		let select = [];
		//TODO need to loop from here to ensure cross joins are covered - i.e. 'from tablea a, tableb b, tablec c' -
		// this is not high priority but is covered in CORE-894
		let fromStatement = this.statement.from[0];
		let tables = [fromStatement];
		let fromClause = ['? ' + (fromStatement.as ? ' AS ' + fromStatement.as : fromStatement.tableid)];

		tableData.push(
			Object.values(
				this.data[
					`${fromStatement.databaseid_orig}_${fromStatement.as ? fromStatement.as_orig : fromStatement.tableid_orig}`
				].__mergedData
			)
		);

		if (this.statement.joins) {
			this.statement.joins.forEach((join) => {
				if (join.joinmode && join.joinmode !== 'INNER') {
					this.has_outer_join = true;
				}
				tables.push(join.table);
				let from = join.joinmode + ' JOIN ? AS ' + (join.as ? join.as : join.table.tableid);

				if (join.on) {
					from += ' ON ' + join.on.toString();
				}
				fromClause.push(from);

				tableData.push(
					Object.values(
						this.data[`${join.table.databaseid_orig}_${join.table.as ? join.table.as_orig : join.table.tableid_orig}`]
							.__mergedData
					)
				);
			});
		}

		//record the fetched attributes so we can compare to what else needs to be grabbed
		let hashAttributes = [];
		let existingAttributes = {};
		tables.forEach((table) => {
			let hash = this.data[`${table.databaseid_orig}_${table.as ? table.as_orig : table.tableid_orig}`].__hashName;
			const tableKey = table.as ? table.as_orig : table.tableid_orig;
			hashAttributes.push({
				key: `${tableKey}.${hash}`,
				schema: table.databaseid_orig,
				table: table.as ? table.as_orig : table.tableid_orig,
				keys: new Set(),
			});
			select.push(`${table.as ? table.as : table.tableid}.\`${hash}\` AS ${generatedName(`${tableKey}.${hash}`)}`);

			existingAttributes[table.as ? table.as_orig : table.tableid_orig] =
				this.data[`${table.databaseid_orig}_${table.as ? table.as_orig : table.tableid_orig}`].__mergedAttributes;
		});

		//TODO there is an error with between statements being converted back to string.  need to handle
		//TODO - CORE-1095 - update how WHERE clause is translated back to SQL query for where expression values include escaped characters
		let whereClause = this.statement.where ? 'WHERE ' + this.statement.where : '';
		whereClause = whereClause.replace(/NOT\(NULL\)/g, 'NOT NULL');

		let orderClause = '';
		let limit = '';
		let offset = '';
		if (this._limitsFirstPass()) {
			if (this.statement.order) {
				// A user alias could repeat another sort key's name or a primary key's `<table>.<key>` name and overwrite
				// it, so sort keys are named by position
				const firstPassOrder = this.statement.order.map((ob, index) => {
					const sortName = generatedName(`order ${index}`);
					const column = ob.initial_select_column;
					select.push(`${column.tableid ? column.tableid + '.' : ''}${column.columnid} AS ${sortName}`);
					return Object.assign(new sqlAst.Expression(), ob, { expression: { toString: () => sortName } });
				});
				orderClause = 'ORDER BY ' + firstPassOrder.join(', ');
			}
			limit = 'LIMIT ' + this.statement.limit;
			offset = this.statement.offset ? 'OFFSET ' + this.statement.offset : '';
		}

		let joined = [];

		try {
			const initialSql = `SELECT ${select.join(', ')} FROM ${fromClause.join(
				' '
			)} ${whereClause} ${orderClause} ${limit} ${offset}`;
			const finalSqlOperation = this._convertColumnsToIndexes(initialSql, tables);
			joined = memoryEngine.query(finalSqlOperation, tableData);
			tableData = null;
		} catch (err) {
			if (err instanceof ClientError) throw err;
			log.error('Error thrown from the in-memory SQL engine in SQLSearch class method processJoins.');
			log.error(err);
			throw new Error('There was a problem processing the data.');
		}

		//collect returned hash values and remove others from table's __mergedData
		if (joined && joined.length > 0) {
			for (let i = 0, len = joined.length; i < len; i++) {
				const pause = this.budget.pause();
				if (pause) await pause;
				const row = joined[i];
				hashAttributes.forEach((hash) => {
					if (row[hash.key] !== null && row[hash.key] !== undefined) {
						hash.keys.add(row[hash.key]);
					}
				});
			}

			for (const hash of hashAttributes) {
				let keys = Object.keys(this.data[`${hash.schema}_${hash.table}`].__mergedData);
				let deleteKeys = difference(
					keys,
					[...hash.keys].map((key) => key.toString())
				);
				for (let i = 0, len = deleteKeys.length; i < len; i++) {
					const pause = this.budget.pause();
					if (pause) await pause;
					const key = deleteKeys[i];
					delete this.data[`${hash.schema}_${hash.table}`].__mergedData[key];
				}
			}
		}
		return {
			existing_attributes: existingAttributes,
			joined_length: joined ? joined.length : 0,
		};
	}

	/**
	 * Gets remaining attribute values for final SQL operation that were not grabbed during first pass
	 * @param existingAttributes
	 * @param rowCount
	 * @returns {Promise<void>}
	 * @private
	 */
	async _getFinalAttributeData(existingAttributes, rowCount): Promise<void> {
		if (rowCount === 0) {
			return;
		}

		let allColumns = [];
		let iterator = new RecursiveIterator(this.columns);
		for (let { node } of iterator) {
			if (node && node.columnid) {
				let found = this._findColumn(node);
				if (found) {
					let tableKey = found.table.as ? found.table.as : found.table.tableid;
					if (!existingAttributes[tableKey] || existingAttributes[tableKey].indexOf(found.attribute) < 0) {
						allColumns.push(found);
					}
				}
			}
		}

		allColumns = uniqBy(allColumns, (attribute) =>
			[
				attribute.table.databaseid,
				attribute.table.as ? attribute.table.as : attribute.table.tableid,
				attribute.attribute,
			].join()
		);

		try {
			await this._getData(allColumns);
		} catch (e) {
			if (isRefusal(e)) throw e;
			log.error('Error thrown from getData in SQLSearch class method getFinalAttributeData.');
			log.error(e);
			throw new Error(SEARCH_ERROR_MSG);
		}
	}

	/**
	 * Organizes the final data searches based on tables being search to ensure we are only searching each table once
	 * @param allColumns - remaining columns to be searched in
	 * @returns {Promise<void>}
	 * @private
	 */
	async _getData(allColumns): Promise<void> {
		try {
			const limitsFirstPass = this._limitsFirstPass();
			const tableSearches = allColumns.reduce((acc, column) => {
				const tableKey = `${column.table.databaseid}_${column.table.as ? column.table.as : column.table.tableid}`;
				if (!acc[tableKey]) {
					acc[tableKey] = {
						schema: column.table.databaseid,
						table: column.table.tableid,
						columns: [column.attribute],
					};
				} else {
					acc[tableKey].columns.push(column.attribute);
				}
				return acc;
			}, Object.create(null));

			for (const schemaTable in tableSearches) {
				const table = tableSearches[schemaTable];
				const mergedData = this.data[schemaTable].__mergedData;
				const mergedHashKeys = [];
				for (let key in mergedData) {
					const pause = this.budget.pause();
					if (pause) await pause;
					mergedHashKeys.push(mergedData[key][0]);
				}
				//we do not need to update the mergedAttrMap values here b/c we will use the index value from
				// __mergedAttributes when do the final translation of the SQL statement
				this.data[schemaTable].__mergedAttributes.push(...table.columns);

				const searchObject = {
					schema: table.schema,
					table: table.table,
					hash_values: mergedHashKeys,
					get_attributes: table.columns,
					hdb_user: this.hdb_user,
				};

				const searchResult = await harperBridge.getDataByHash(searchObject, true);
				const tableColsLength = table.columns.length;
				const relationshipColumns = this.data[schemaTable].__relationshipColumns;
				const asData = relationshipColumns && table.columns.map((column) => relationshipColumns.has(column));

				for (let i = 0, len = mergedHashKeys.length; i < len; i++) {
					const pause = this.budget.pause();
					if (pause) await pause;
					const theId = mergedHashKeys[i];
					const theRow = searchResult.get(theId);
					// The by-id read includes expired-but-unswept rows, as the first pass's search does, so a row is absent
					// here only if it was deleted between passes. It can be dropped only while the page is not cut yet:
					// nothing refills a cut page.
					if (theRow == null) {
						if (limitsFirstPass) throw new ServerError('A row on the first pass page was removed before it was read');
						delete this.data[schemaTable].__mergedData[theId];
						continue;
					}
					for (let j = 0; j < tableColsLength; j++) {
						const val = table.columns[j];
						let attrVal = theRow[val] === undefined ? null : theRow[val];
						if (asData?.[j]) attrVal = relatedRecordData(attrVal);
						this.data[schemaTable].__mergedData[theId].push(attrVal);
					}
				}
			}
		} catch (e) {
			log.error('Error thrown from getDataByHash function in SQLSearch class method getData.');
			log.error(e);
			throw e;
		}
	}

	/**
	 * Takes all of the raw data and executes the full SQL from the AST against the data.
	 * @returns {Promise<[finalResults]>}
	 * @private
	 */
	async _finalSQL() {
		let tableData = [];
		//TODO need to loop from here to ensure cross joins are covered - i.e. 'from tablea a, tableb b, tablec c' -
		// this is not high priority but is covered in CORE-894
		let fromStatement = this.statement.from[0];
		tableData.push(
			Object.values(
				this.data[
					`${fromStatement.databaseid_orig}_${fromStatement.as ? fromStatement.as_orig : fromStatement.tableid_orig}`
				].__mergedData
			)
		);
		fromStatement.as = fromStatement.as ? fromStatement.as : fromStatement.tableid;
		fromStatement.databaseid = '';
		fromStatement.tableid = '?';

		if (this.statement.joins) {
			this.statement.joins.forEach((join) => {
				join.as = join.as ? join.as : join.table.tableid;

				tableData.push(
					Object.values(
						this.data[`${join.table.databaseid_orig}_${join.table.as ? join.table.as_orig : join.table.tableid_orig}`]
							.__mergedData
					)
				);
				join.table.databaseid = '';
				join.table.tableid = '?';
			});
		}

		if (this.statement.order) {
			this.statement.order.forEach((ob) => {
				if (!ob.initial_select_column) {
					return;
				}
				const found = this.statement.columns.filter((col) => {
					const colExpression = col.aggregatorid ? col.expression : col;
					const colAlias = col.aggregatorid ? col.as_orig : colExpression.as_orig;

					if (!ob.expression.tableid) {
						return (
							colExpression.columnid_orig === ob.expression.columnid_orig || ob.expression.columnid_orig === colAlias
						);
					} else {
						return (
							colExpression.columnid_orig === ob.expression.columnid_orig &&
							colExpression.tableid_orig === ob.expression.tableid_orig
						);
					}
				});

				if (found.length === 0) {
					ob.expression.columnid = ob.initial_select_column.columnid;
				}
			});
		}

		//if we processed the offset in first sql pass it will force it again which will cause no records to be returned
		// this deletes the offset and also the limit if they were already run in the first pass
		if (this._limitsFirstPass()) {
			delete this.statement.limit;
			delete this.statement.offset;
		}

		let finalResults = undefined;
		try {
			let sql = this._buildSQL();
			log.trace(`Final SQL: ${sql}`);
			finalResults = memoryEngine.query(sql, tableData);
			if (this.has_outer_join) {
				finalResults = this._translateUndefinedValues(finalResults);
			}
			log.trace(`Final in-memory SQL results data included ${finalResults.length} rows`);
		} catch (err) {
			if (err instanceof ClientError) throw err;
			log.error('Error thrown from the in-memory SQL engine in SQLSearch class method finalSQL.');
			log.error(err);
			throw new Error('There was a problem running the generated sql.');
		}

		return finalResults;
	}

	/**
	 * Translates undefined values to nulls in the result data
	 * @param data
	 * @returns {any[]}
	 * @private
	 */
	_translateUndefinedValues(data): any[] {
		try {
			let finalData = [];
			for (const row of data) {
				let finalRow = Object.create(null);
				Object.keys(row).forEach((key) => {
					if (row[key] === undefined) {
						finalRow[key] = null;
					} else {
						finalRow[key] = row[key];
					}
				});
				finalData.push(finalRow);
			}
			return finalData;
		} catch (e) {
			log.error(hdbErrors.HDB_ERROR_MSGS.OUTER_JOIN_TRANSLATION_ERROR);
			log.trace(e.stack);
			return data;
		}
	}

	/**
	 * There is a bug in alasql where functions with aliases get their alias duplicated in the sql string.
	 * we need to parse out the duplicate and replace with an empty string
	 * @returns {string}
	 * @private
	 */
	_buildSQL(callConvertToIndexes = true): string {
		let sql = this.statement.toString();
		sql = sql.replace(/NOT\(NULL\)/g, 'NOT NULL');

		this.statement.columns.forEach((column) => {
			if (column.funcid && column.as) {
				let columnString = column.toString().replace(' AS ' + column.as, '');
				sql = sql.replace(column.toString(), columnString);
			}
		});

		if (callConvertToIndexes === true) {
			return this._convertColumnsToIndexes(sql, this.tables);
		}

		return sql;
	}

	/**
	 * Replaces each backticked column name in the statement text with the index of its value in the table's merged
	 * rows. It works from the lexer's tokens, so text inside a string literal is never read as a name.
	 * @param sqlStatement
	 * @param tables
	 * @returns {string}
	 * @private
	 */
	_convertColumnsToIndexes(sqlStatement, tables): string {
		const tablesMap = {};
		tables.forEach((table) => {
			if (table.databaseid_orig) {
				tablesMap[`${table.databaseid_orig}_${table.as ? table.as_orig : table.tableid_orig}`] = table.as
					? table.as
					: table.tableid;
			} else {
				tablesMap[`${table.databaseid}_${table.as ? table.as : table.tableid}`] = `\`${
					table.as ? table.as : table.tableid
				}\``;
			}
		});
		const indexesByTable = new Map<string, Map<string, number>>();
		const firstIndexes = new Map<string, number>();
		for (const schemaTable in this.data) {
			const indexes = new Map<string, number>();
			this.data[schemaTable].__mergedAttributes.forEach((attr, index) => {
				const name = `\`${attr}\``;
				if (!indexes.has(name)) indexes.set(name, index);
				if (!firstIndexes.has(name)) firstIndexes.set(name, index);
			});
			indexesByTable.set(tablesMap[schemaTable], indexes);
		}

		const tokens = tokenize(sqlStatement);
		let finalSql = '';
		let copiedTo = 0;
		for (let i = 0; i < tokens.length; i++) {
			const token = tokens[i];
			if (token.type !== 'BRALITERAL') continue;
			// Column.toString() writes a name holding a space, dot, dash or bracket as [`name`].
			const name = token.text.startsWith('[`') ? token.text.slice(1, -1) : token.text;
			if (name[0] !== '`') continue;
			const tableIndexes = tokens[i - 1]?.type === 'DOT' ? indexesByTable.get(tokens[i - 2]?.text) : undefined;
			const index = tableIndexes?.get(name) ?? firstIndexes.get(name);
			if (index === undefined) continue;
			finalSql += `${sqlStatement.slice(copiedTo, token.start)}[${index}]`;
			copiedTo = token.end;
		}
		return finalSql + sqlStatement.slice(copiedTo);
	}

	/**
	 * @returns {Promise<any[]>}
	 * @private
	 */
	async _simpleSQLQuery(): Promise<any[]> {
		let aliasMap = this.statement.columns.reduce((acc, col) => {
			if (col.as_orig && col.as_orig != col.columnid_orig) {
				acc[col.columnid_orig] = col.as_orig;
			} else if (!acc[col.columnid_orig]) {
				acc[col.columnid_orig] = col.columnid_orig;
			}
			return acc;
		}, Object.create(null));

		const fetchAttributesObjs = this.fetch_attributes.reduce((acc, attr) => {
			const schemaTable = `${attr.table.databaseid}_${attr.table.as ? attr.table.as : attr.table.tableid}`;
			if (!acc[schemaTable]) {
				acc[schemaTable] = Object.create(null);
			}
			acc[schemaTable][aliasMap[attr.attribute]] = null;
			return acc;
		}, Object.create(null));

		for (const attribute of this.fetch_attributes) {
			const schemaTable = `${attribute.table.databaseid}_${
				attribute.table.as ? attribute.table.as : attribute.table.tableid
			}`;

			let searchObject: SearchObject = {
				schema: attribute.table.databaseid,
				table: attribute.table.tableid,
				get_attributes: [attribute.attribute],
				hdb_user: this.hdb_user,
			};

			try {
				searchObject.attribute = attribute.attribute;
				searchObject.value = '*';
				const matchingData = await harperBridge.getDataByValue(searchObject);

				for (const [hashVal, record] of matchingData) {
					const pause = this.budget.pause();
					if (pause) await pause;
					if (!this.data[schemaTable].__mergedData[hashVal]) {
						if (record[attribute.attribute] === undefined) record[attribute.attribute] = null;
						this.data[schemaTable].__mergedData[hashVal] = { ...fetchAttributesObjs[schemaTable] };
					}
					this.data[schemaTable].__mergedData[hashVal][aliasMap[attribute.attribute]] =
						record[attribute.attribute] ?? null;
				}
			} catch (err) {
				if (isRefusal(err)) throw err;
				log.error('There was an error when processing this SQL operation.  Check your logs');
				log.error(err);
				throw new Error(SEARCH_ERROR_MSG);
			}
		}
		// Object.keys gives Object.values' order, and building the rows here keeps one call over every row off the loop
		const mergedData = Object.values(this.data)[0].__mergedData;
		const rows = [];
		for (const hashVal of Object.keys(mergedData)) {
			const pause = this.budget.pause();
			if (pause) await pause;
			rows.push(mergedData[hashVal]);
		}
		return rows;
	}
}

export default SQLSearch;
