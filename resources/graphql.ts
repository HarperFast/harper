import { dirname } from 'node:path';
import { Script } from 'node:vm';
import { scopedTableFactory, table, databaseResidencyBlockReason, databases as loadedDatabases } from './databases.ts';
import {
	prepareResidencyDeclaration,
	readResidencyMap,
	assertResidencyEngine,
	ResidencyPlacementError,
} from './residencyMaps.ts';
import { normalizeResidencyPolicy, sameResidencyPolicy, unsupportedResidencyPolicy } from './residencyPolicy.ts';
import { getWorkerIndex } from '../server/threads/manageThreads.ts';
import { thisThreadOwnsApplication } from '../server/threads/isolatedApplications.ts';
import { Resources } from './Resources.ts';
import type { DirectiveNode, NamedTypeNode, StringValueNode, ValueNode } from 'graphql';
import { ClientError } from '../utility/errors/hdbError.ts';
import {
	attributeToFragment,
	isSunsetDate,
	type AttributeDeprecation,
	type JsonSchemaFragment,
} from './jsonSchemaTypes.ts';
import harperLogger from '../utility/logging/harper_logger.ts';
import { compileFullTextDefinitions, compileFullTextFields } from './fullTextSchema.ts';
import { validateDecisionSchema } from './models/decision.ts';
import { assertDerivedFieldOwnership } from './models/embedHook.ts';
import type { DecideConfig } from './models/decideHook.ts';
import type { DecisionLeaf } from './models/types.ts';
import { compileRowAccess } from './rowAccess.ts';

const PRIMITIVE_TYPES = ['ID', 'Int', 'Float', 'Long', 'String', 'Boolean', 'Date', 'Bytes', 'Any', 'BigInt', 'Blob'];

// coerce directive arg values by their AST node kind so numbers arrive as numbers,
// not as the string literals they're stored as on IntValue/FloatValue nodes.
function coerceDirectiveValue(node: ValueNode): any {
	switch (node.kind) {
		case 'IntValue':
		case 'FloatValue':
			return Number((node as { value: string }).value);
		case 'BooleanValue':
		case 'StringValue':
		case 'EnumValue':
			return (node as { value: unknown }).value;
		case 'NullValue':
			return null;
		case 'ListValue':
			return node.values.map(coerceDirectiveValue);
		case 'ObjectValue': {
			const value: Record<string, unknown> = Object.create(null);
			for (const field of node.fields) {
				if (Object.hasOwn(value, field.name.value))
					throw new ClientError(`Directive object declares "${field.name.value}" more than once`, 400);
				value[field.name.value] = coerceDirectiveValue(field.value);
			}
			return value;
		}
		default:
			return (node as { value?: unknown }).value;
	}
}

const DECIDE_STRING_ARGS = new Set(['source', 'model', 'confidence', 'decision', 'instructions']);
const DECIDE_INT_ARGS = new Set(['minimum', 'maximum']);

/**
 * `@decide(source, values | minimum/maximum, model?, confidence?, decision?, instructions?)`: the attribute
 * type selects the decision leaf (String → the `values` enum, Boolean, Int → a bounded range),
 * and the leaf is validated here so a bad closed set fails the schema load, not the first write.
 * Field references (source, confidence, decision) are checked once every field of the type is known.
 */
function parseDecideDirective(directive: DirectiveNode, property: any): DecideConfig {
	const target = `@decide on "${property.name}"`;
	const args: {
		source?: string;
		model?: string;
		confidence?: string;
		decision?: string;
		instructions?: string;
		values?: string[];
		minimum?: number;
		maximum?: number;
	} = {};
	for (const arg of directive.arguments || []) {
		const name = arg.name.value;
		if (Object.hasOwn(args, name)) throw new ClientError(`${target} declares "${name}" more than once`, 400);
		const value = arg.value;
		if (DECIDE_STRING_ARGS.has(name)) {
			if (value.kind !== 'StringValue')
				throw new ClientError(`@decide(${name}: ...) on "${property.name}" expects a string literal`, 400);
			args[name] = value.value;
		} else if (DECIDE_INT_ARGS.has(name)) {
			if (value.kind !== 'IntValue')
				throw new ClientError(`@decide(${name}: ...) on "${property.name}" expects an integer literal`, 400);
			args[name] = Number(value.value);
		} else if (name === 'values') {
			if (value.kind !== 'ListValue' || value.values.some((item) => item.kind !== 'StringValue'))
				throw new ClientError(`@decide(values: ...) on "${property.name}" expects a list of string literals`, 400);
			args.values = value.values.map((item) => (item as StringValueNode).value);
		} else throw new ClientError(`${target} has an unknown argument "${name}"`, 400);
	}
	if (!args.source) throw new ClientError(`${target} requires a "source" argument`, 400);
	for (const name of ['confidence', 'decision'] as const)
		if (args[name] === '') throw new ClientError(`${target}: "${name}" must name a field`, 400);
	const hasRange = args.minimum !== undefined || args.maximum !== undefined;
	let schema: DecisionLeaf;
	switch (property.type) {
		case 'String':
			if (!args.values)
				throw new ClientError(`${target} requires "values" (the allowed strings) on a String attribute`, 400);
			if (hasRange) throw new ClientError(`${target} takes "minimum" and "maximum" only on an Int attribute`, 400);
			schema = { enum: args.values };
			break;
		case 'Boolean':
			if (args.values || hasRange)
				throw new ClientError(`${target} takes no "values", "minimum" or "maximum" on a Boolean attribute`, 400);
			schema = { type: 'boolean' };
			break;
		case 'Int':
			if (args.values)
				throw new ClientError(`${target} takes "minimum" and "maximum", not "values", on an Int attribute`, 400);
			if (args.minimum === undefined || args.maximum === undefined)
				throw new ClientError(`${target} requires both "minimum" and "maximum" on an Int attribute`, 400);
			// Table validation holds an Int to 32 bits; a wider bound would load and then fail every write.
			for (const [name, bound] of Object.entries({ minimum: args.minimum, maximum: args.maximum }))
				if (bound >> 0 !== bound)
					throw new ClientError(`${target}: "${name}" must be an integer from -2147483648 to 2147483647`, 400);
			schema = { type: 'integer', minimum: args.minimum, maximum: args.maximum };
			break;
		default:
			throw new ClientError(
				`${target} requires a String, Boolean or Int attribute type; got "${property.type === 'array' ? '[...]' : property.type}"`,
				400
			);
	}
	try {
		validateDecisionSchema(schema);
	} catch (err) {
		throw new ClientError(`${target}: ${(err as Error).message}`, 400);
	}
	if (property.nullable === false)
		throw new ClientError(`${target} cannot be declared non-null: a null source clears the attribute`, 400);
	if (property.isPrimaryKey || property.computed)
		throw new ClientError(`${target} cannot combine with @primaryKey or @computed`, 400);
	const fields = new Set([property.name, args.source, args.confidence, args.decision].filter(Boolean));
	if (fields.size !== 2 + (args.confidence ? 1 : 0) + (args.decision ? 1 : 0))
		throw new ClientError(
			`${target}: the attribute, "source", "confidence" and "decision" must be different fields`,
			400
		);
	const config: DecideConfig = { source: args.source, model: args.model ?? 'default', schema };
	if (args.confidence) config.confidence = args.confidence;
	if (args.decision) config.decision = args.decision;
	if (args.instructions) config.instructions = args.instructions;
	return config;
}

/**
 * Spec-shaped mistakes (an unknown argument, a repeat, a non-string reason) loaded before Harper kept this
 * directive, so they warn and are ignored; a malformed `sunset`, Harper's own argument, fails the load.
 */
function parseDeprecatedDirective(
	directive: DirectiveNode,
	target: string,
	where: string,
	warn: (message: string) => void
): AttributeDeprecation {
	let reason: string | undefined;
	let sunset: string | undefined;
	const seen = new Set<string>();
	for (const arg of directive.arguments || []) {
		const name = arg.name.value;
		if (name !== 'reason' && name !== 'sunset') {
			warn(`@deprecated on "${target}" ignores its unknown argument "${name}", ${where}`);
			continue;
		}
		if (seen.has(name)) {
			warn(`@deprecated on "${target}" ignores a repeated "${name}", ${where}`);
			continue;
		}
		seen.add(name);
		// the spec types `reason` as a nullable String, so an explicit null is a valid declaration of no reason
		if (arg.value.kind === 'NullValue') continue;
		if (name === 'sunset') {
			if (arg.value.kind !== 'StringValue' || !isSunsetDate(arg.value.value))
				throw new ClientError(
					`@deprecated(sunset: ...) on "${target}" expects an ISO 8601 date such as "2027-06-01", ${where}`,
					400
				);
			sunset = arg.value.value;
		} else if (arg.value.kind !== 'StringValue') {
			warn(`@deprecated on "${target}" ignores a reason that is not a string, ${where}`);
		} else reason = arg.value.value;
	}
	// built in a fixed key order: the catalog compares rows by JSON, so reordered arguments are no change
	const deprecation: AttributeDeprecation = {};
	if (reason !== undefined) deprecation.reason = reason;
	if (sunset !== undefined) deprecation.sunset = sunset;
	return deprecation;
}

if (!server.knownGraphQLDirectives) {
	server.knownGraphQLDirectives = [];
}
server.knownGraphQLDirectives.push(
	'table',
	'sharded',
	'sealed',
	'export',
	'primaryKey',
	'indexed',
	'computed',
	'embed',
	'decide',
	'fullText',
	'relationship',
	'createdTime',
	'updatedTime',
	'expiresAt',
	'allow',
	'enumerable',
	'hidden',
	'rowAccess'
);
/**
 * This is the entry point for handling GraphQL schemas (and server-side defined queries, eventually). This will be
 * called for schemas, and this will parse the schema (into an AST), and use it to ensure all specified tables and their
 * attributes exist. This is intended to be the default/primary way to define a table in Harper. This supports various
 * directives for configuring indexing, attribute types, table configuration, and more.
 *
 * @param gqlContent
 * @param relativePath
 * @param filePath
 * @param resources
 */
export function handleApplication(scope: import('../components/Scope.ts').Scope) {
	let initialLoadComplete = false;
	scope.handleEntry(async (entry) => {
		if (initialLoadComplete) {
			scope.requestRestart();
			return;
		}

		if (entry.eventType === 'unlink') return;
		if (entry.entryType === 'directory') {
			scope.logger.warn?.('graphqlSchema currently does not handle directories. Specify file patterns only.');
			return;
		}

		await processGraphQLSchema(
			(entry as any).contents,
			entry.urlPath,
			entry.absolutePath,
			scope.resources,
			scopedTableFactory(scope.applicationScope?.branches, thisThreadOwnsApplication(scope.applicationScope?.name)),
			scope.logger,
			scope.applicationScope?.branches
		);
	});
	// Settles with the load's real outcome, so a diagnosed failure is not left for the loader's watchdog
	// to report while it holds the plugin-wide load lock (#1917). The flag advances either way: a schema
	// corrected afterwards belongs on the restart path.
	return scope.waitForInitialLoads().finally(() => {
		initialLoadComplete = true;
	});
}

function describeLocation(loc: { startToken?: { line: number; column: number } } | undefined) {
	const token = loc?.startToken;
	return token ? `line ${token.line}, column ${token.column}` : 'an unknown location';
}

async function processGraphQLSchema(
	gqlContent,
	urlPath,
	filePath,
	resources,
	declareTable: typeof table = table,
	logger: { warn?: (...args: any[]) => void; error?: (...args: any[]) => void } = harperLogger,
	branches?: Map<string, unknown>
) {
	// lazy load the graphql package so we don't load it for users that don't use graphql
	const { parse, Source, Kind, specifiedDirectives } = await import('graphql');
	let ast;
	try {
		ast = parse(new Source(gqlContent.toString(), filePath));
	} catch (error) {
		// GraphQLError.toString() is the only rendering carrying the source excerpt and caret; `.stack`,
		// which the logger prefers, points at Harper internals. It stays out of the thrown message: a
		// failed component's ErrorResource message becomes the REST problem title.
		logger.error?.(`Invalid GraphQL schema in ${filePath}:\n${error}`);
		throw new Error(`Invalid GraphQL schema${urlPath ? ` at ${urlPath}` : ''}`);
	}
	// Spec-defined and schema-declared directives are not unknown just because Harper ignores them.
	const recognizedDirectives = new Set([
		...server.knownGraphQLDirectives,
		...specifiedDirectives.map((directive) => directive.name),
	]);
	for (const definition of ast.definitions) {
		if (definition.kind === Kind.DIRECTIVE_DEFINITION) recognizedDirectives.add(definition.name.value);
	}
	const types = new Map();
	const tables = [];
	const shardedDeclarations = new Map<any, any>();
	// we begin by iterating through the definitions in the AST to get the types and convert them
	// to a friendly format for table attributes
	for (const definition of ast.definitions) {
		switch (definition.kind) {
			case Kind.OBJECT_TYPE_DEFINITION:
				const typeName = definition.name.value;
				// use type name as the default table
				const attributes: any[] = [];
				const typeProperties: Record<string, JsonSchemaFragment> = {};
				const typeDef: any = {
					table: null,
					database: null,
					attributes,
					properties: typeProperties,
					fullTextIndexes: [],
					fullTextFields: [],
					residency: null,
				};
				if (definition.description?.value) typeDef.description = definition.description.value;
				types.set(typeName, typeDef);
				resources.allTypes.set(typeName, typeDef);
				for (const directive of definition.directives) {
					const directiveName = directive.name.value;
					if (directiveName === 'table') {
						for (const arg of directive.arguments) {
							if (arg.name.value === 'residency' || arg.name.value === 'sharded')
								throw new ClientError('Use the @sharded directive', 400);
							const value = coerceDirectiveValue(arg.value);
							// a null sealed means not given: it keeps an earlier @sealed and the table's current setting
							if (arg.name.value === 'sealed' && value === null) continue;
							typeDef[arg.name.value] = value;
						}
						// @table is the canonical schema-defined declaration; pass the flag explicitly so
						// the existing-Table re-assert in databases.ts::table() fires on every reload.
						typeDef.schemaDefined = true;
						typeDef.schemaRelationshipsDefined = true;
						if (typeDef.schema) typeDef.database = typeDef.schema;
						if (!typeDef.table) typeDef.table = typeName;
						if (typeDef.audit) typeDef.audit = typeDef.audit !== 'false';
						// Boolean directive args arrive as actual booleans; tolerate string forms too.
						if (typeDef.randomAccessFields !== undefined)
							typeDef.randomAccessFields = typeDef.randomAccessFields === true || typeDef.randomAccessFields === 'true';
						if (typeDef.sealed !== undefined) {
							if (
								typeDef.sealed !== true &&
								typeDef.sealed !== false &&
								typeDef.sealed !== 'true' &&
								typeDef.sealed !== 'false'
							)
								throw new ClientError(`@table(sealed) on ${typeName} must be true or false`, 400);
							typeDef.sealed = typeDef.sealed === true || typeDef.sealed === 'true';
						}
						typeDef.expiration ??= null;
						typeDef.eviction ??= null;
						// null clears rules a reload removed, as for cacheControl
						typeDef.rowAccess ??= null;
						// schema is authoritative for the TTL and cacheControl: null (vs undefined) clears a removed directive on reload;
						// coerce to a header-safe string so a non-string arg or CRLF can't reach the HTTP response
						typeDef.cacheControl =
							typeDef.cacheControl == null
								? null
								: String(typeDef.cacheControl)
										.replace(/[\r\n]+/g, ' ')
										.trim();
						tables.push(typeDef);
					}
					if (directiveName === 'residency') throw new ClientError('Unknown directive @residency; use @sharded', 400);
					if (directiveName === 'sharded') {
						if (shardedDeclarations.has(typeDef)) throw new ClientError('A table may declare @sharded only once', 400);
						const policy = {};
						for (const arg of directive.arguments ?? []) {
							if (!['slots', 'by', 'slotFrom'].includes(arg.name.value))
								throw new ClientError(`Unknown @sharded argument ${arg.name.value}`, 400);
							if (Object.hasOwn(policy, arg.name.value))
								throw new ClientError(`Duplicate @sharded argument ${arg.name.value}`, 400);
							policy[arg.name.value] = coerceDirectiveValue(arg.value);
						}
						shardedDeclarations.set(typeDef, policy);
					}
					if (directive.name.value === 'rowAccess') {
						const rowAccess = {};
						for (const arg of directive.arguments ?? []) {
							if (!['read', 'write'].includes(arg.name.value))
								throw new ClientError(`Unknown @rowAccess argument ${arg.name.value}; use read and write`, 400);
							rowAccess[arg.name.value] = coerceDirectiveValue(arg.value);
						}
						typeDef.rowAccess = rowAccess;
					}
					if (directive.name.value === 'sealed') typeDef.sealed = true;
					if (directive.name.value === 'splitSegments') typeDef.splitSegments = true;
					if (directive.name.value === 'replicate') typeDef.replicate = true;
					if (directive.name.value === 'hidden') typeDef.hidden = true;
					if (directive.name.value === 'fullText')
						throw new ClientError('@fullText must be declared on a FullText field', 400);
					if (directive.name.value === 'export') {
						typeDef.export = true;
						for (const arg of directive.arguments) {
							if (typeof typeDef.export !== 'object') typeDef.export = {};
							typeDef.export[arg.name.value] = (arg.value as StringValueNode).value;
						}
					}
				}
				let hasPrimaryKey = false;
				function getProperty(type) {
					if (type.kind === 'NonNullType') {
						const property = getProperty(type.type);
						property.nullable = false;
						return property;
					}
					if (type.kind === 'ListType') {
						return {
							type: 'array',
							elements: getProperty(type.type),
						};
					}
					const typeName = (type as NamedTypeNode).name?.value;
					if (typeName === 'FullText') throw new ClientError('FullText fields require @fullText', 400);
					const property = { type: typeName };
					Object.defineProperty(property, 'location', { value: type.loc.startToken });
					return property;
				}
				const attributesObject = {};
				for (const field of definition.fields) {
					const name = field.name.value;
					const fullTextDirectives = field.directives.filter(({ name }) => name.value === 'fullText');
					if (fullTextDirectives.length > 0) {
						if (fullTextDirectives.length !== 1)
							throw new ClientError(`Full-text field "${name}" requires exactly one @fullText directive`, 400);
						if (field.type.kind !== 'NamedType' || field.type.name.value !== 'FullText')
							throw new ClientError(`@fullText field "${name}" requires the nullable FullText type`, 400);
						for (const directive of field.directives) {
							if (directive.name.value !== 'fullText')
								throw new ClientError(
									`Full-text field "${name}" cannot use @${directive.name.value}; configure permissions and record values on its source fields`,
									400
								);
						}
						const index: Record<string, unknown> = Object.create(null);
						index.name = name;
						for (const arg of fullTextDirectives[0].arguments || []) {
							if (arg.name.value === 'name')
								throw new ClientError(`@fullText uses the field name "${name}"; remove its name argument`, 400);
							if (Object.hasOwn(index, arg.name.value))
								throw new ClientError(`@fullText declares "${arg.name.value}" more than once`, 400);
							index[arg.name.value] = coerceDirectiveValue(arg.value);
						}
						typeDef.fullTextIndexes.push(index);
						typeDef.fullTextFields.push(name);
						continue;
					}
					const property = getProperty(field.type);
					property.name = field.name.value;
					if (field.description?.value) property.description = field.description.value;
					attributes.push(property);
					attributesObject[property.name] = undefined; // this is used as a backup scope for computed properties
					for (const directive of field.directives) {
						const directiveName = directive.name.value;
						if (directiveName === 'primaryKey') {
							if (hasPrimaryKey)
								logger.warn?.(
									`Can not define two attributes as a primary key, at ${describeLocation(directive.loc)} in ${filePath}`
								);
							else {
								property.isPrimaryKey = true;
								hasPrimaryKey = true;
							}
						} else if (directiveName === 'indexed') {
							const indexedDefinition = {};
							// store indexed arguments for configurable indexes.
							for (const arg of directive.arguments || []) {
								indexedDefinition[arg.name.value] = coerceDirectiveValue(arg.value);
							}
							property.indexed = indexedDefinition;
						} else if (directiveName === 'computed') {
							for (const arg of directive.arguments || []) {
								if (arg.name.value === 'from') {
									const computedFromExpression = (arg.value as StringValueNode).value;
									property.computedFromExpression = computedFromExpression;
									property.computed = {
										from: createComputedFrom(computedFromExpression, arg, attributesObject),
									};
									// if the version is not defined, we use the computed from expression as the version, any changes to the computed from expression will trigger a version change and reindex
									if (property.version == undefined) property.version = computedFromExpression;
								} else if (arg.name.value === 'version') {
									property.version = (arg.value as StringValueNode).value;
								}
							}
							property.computed = property.computed || true;
						} else if (directiveName === 'embed') {
							// `@embed(source, model)`: on write, embed `record[source]` into this
							// attribute and auto-index it with HNSW.
							const embedDefinition: { source?: string; model?: string } = {};
							for (const arg of directive.arguments || []) {
								if (arg.value.kind !== 'StringValue')
									throw new ClientError(
										`@embed(${arg.name.value}: ...) on "${property.name}" expects a string literal`,
										400
									);
								embedDefinition[arg.name.value] = (arg.value as StringValueNode).value;
							}
							if (!embedDefinition.source || !embedDefinition.model) {
								const loc = directive.loc;
								throw new ClientError(
									`@embed on "${property.name}" requires both "source" and "model" arguments` +
										(loc ? ` (line ${loc.startToken?.line ?? '?'}, column ${loc.startToken?.column ?? '?'})` : ''),
									400
								);
							} else {
								property.embed = embedDefinition;
								// Version carries the model so a model change triggers a reindex (re-index only, not re-embed).
								if (property.version == undefined) {
									property.version = `embed:${embedDefinition.model}`;
								}
							}
						} else if (directiveName === 'decide') {
							// Resolved after the field's other directives so @primaryKey / @computed in any
							// order are seen; the ownership checks below need every field of the type.
							property.decide = directive;
						} else if (directiveName === 'relationship') {
							const relationshipDefinition = {};
							for (const arg of directive.arguments) {
								relationshipDefinition[arg.name.value] = (arg.value as StringValueNode).value;
							}
							property.relationship = relationshipDefinition;
						} else if (directiveName === 'createdTime') {
							property.assignCreatedTime = true;
						} else if (directiveName === 'updatedTime') {
							property.assignUpdatedTime = true;
						} else if (directiveName === 'expiresAt') {
							property.expiresAt = true;
							logger.warn?.(
								`@expiresAt is deprecated, at ${describeLocation(directive.loc)} in ${filePath}: set a record's expiry with context.expiresAt or the write's expiresAt option, or give the table an expiration. Until then the field still sets the record's expiry; it is indexed only with @indexed.`
							);
						} else if (directiveName === 'enumerable') {
							property.enumerable = true;
						} else if (directiveName === 'hidden') {
							property.hidden = true;
						} else if (directiveName === 'allow') {
							const authorizedRoles = (property.authorizedRoles = []);
							for (const arg of directive.arguments) {
								if (arg.name.value === 'role') {
									authorizedRoles.push((arg.value as StringValueNode).value);
								}
							}
						} else if (directiveName === 'deprecated') {
							const where = `at ${describeLocation(directive.loc)} in ${filePath}`;
							if (property.deprecated)
								logger.warn?.(
									`@deprecated is declared more than once on "${typeName}.${property.name}"; the first applies, ${where}`
								);
							else
								property.deprecated = parseDeprecatedDirective(
									directive,
									`${typeName}.${property.name}`,
									where,
									(message) => logger.warn?.(message)
								);
						} else if (!recognizedDirectives.has(directiveName)) {
							logger.warn?.(
								`@${directiveName} is an unknown field directive, at ${describeLocation(directive.loc)} in ${filePath}`
							);
						}
					}
					// a client cannot stop sending the key it addresses records by
					if (property.deprecated && property.isPrimaryKey) {
						logger.warn?.(
							`@deprecated is ignored on the primary key "${typeName}.${property.name}", at ${describeLocation(field.loc)} in ${filePath}`
						);
						delete property.deprecated;
					}
					// @embed targets a vector column and auto-indexes it with HNSW; resolved after all
					// directives so an explicit @indexed (in any order) is honored. The target must be an
					// array (e.g. [Float]) — a scalar would store the vector wrong and HNSW-index a non-vector.
					if (property.embed) {
						const elementType =
							property.type === 'array' ? (property as { elements?: { type?: string } }).elements?.type : undefined;
						if (property.type !== 'array' || elementType !== 'Float')
							throw new ClientError(
								`@embed on "${property.name}" requires a [Float] attribute type; got "${property.type === 'array' ? `[${elementType ?? '?'}]` : property.type}"`,
								400
							);
						if (!property.indexed) property.indexed = { type: 'HNSW' };
						else if ((property.indexed as { type?: string }).type !== 'HNSW')
							throw new ClientError(
								`@embed on "${property.name}" auto-indexes with HNSW; remove the conflicting @indexed or set @indexed(type: "HNSW")`,
								400
							);
					}
					if (property.decide) property.decide = parseDecideDirective(property.decide, property);
				}
				assertDerivedFieldOwnership(attributes as any[]);
				if (shardedDeclarations.has(typeDef) && !typeDef.table)
					throw new ClientError('@sharded is only supported on a @table type', 400);
				if (
					shardedDeclarations.get(typeDef)?.by !== undefined &&
					!attributes.some((attribute) => attribute.indexed && !attribute.isPrimaryKey)
				)
					throw new ClientError(
						'@sharded by requires a secondary index until slot-bearing id-only stubs are supported',
						400
					);
				if (typeDef.fullTextIndexes.length > 0 && !typeDef.table)
					throw new ClientError('@fullText is only supported on a @table type', 400);
				typeDef.fullTextIndexes = compileFullTextDefinitions(typeDef.fullTextIndexes, attributes);
				typeDef.fullTextFields = compileFullTextFields(typeDef.fullTextFields, typeDef.fullTextIndexes, attributes);
				// Project the array form into the canonical `properties` Record (JSON-Schema-shaped,
				// keyed by attribute name). Both shapes are co-populated in this single pass;
				// downstream consumers (MCP, OpenAPI) read whichever form they prefer.
				// `attributeToFragment` handles array types recursively so primitive arrays
				// (e.g. `[String]`) emit `{ type: 'array', items: { type: 'string' } }`.
				for (const prop of attributes as any[]) {
					typeProperties[prop.name] = attributeToFragment(prop);
				}
				typeDef.type = typeName;
		}
	}
	// check the types and if any types reference other types, fill those in.
	function connectPropertyType(property) {
		const targetTypeDef = types.get(property.type);
		if (targetTypeDef) {
			// `property.properties` on a complex-type attribute carries the nested Array of
			// sub-attributes (Attribute.properties — Array<Attribute>). Keep reading from
			// `targetTypeDef.attributes` (the internal Array form) rather than the new
			// class-level `typeDef.properties` (the Record canonical surface).
			Object.defineProperty(property, 'properties', { value: targetTypeDef.attributes });
			Object.defineProperty(property, 'definition', { value: targetTypeDef });
		} else if (property.type === 'array') connectPropertyType(property.elements);
		else if (!PRIMITIVE_TYPES.includes(property.type)) {
			if (getWorkerIndex() === 0)
				logger.error?.(
					`The type ${property.type} is unknown at line ${property.location.line}, column ${property.location.column}, in ${filePath}`
				);
		}
	}
	for (const typeDef of types.values()) {
		for (const property of typeDef.attributes) {
			connectPropertyType(property);
			const relationshipType = property.definition || property.elements?.definition;
			if (property.relationship && relationshipType?.table) {
				Object.defineProperty(property, 'relationshipReference', {
					value: {
						database: relationshipType.database || 'data',
						table: relationshipType.table,
					},
					configurable: true,
				});
			}
		}
	}
	// any tables that are defined in the schema can now be registered
	for (const typeDef of tables) {
		const declaration = shardedDeclarations.get(typeDef);
		if (declaration) {
			const unsupported = unsupportedResidencyPolicy(declaration, `${typeDef.database || 'data'}.${typeDef.table}`);
			if (unsupported) throw new ClientError(unsupported, 400);
		}
		if (declaration?.by !== undefined) {
			const attribute = typeDef.attributes.find((attribute) => attribute.name === declaration.by);
			if (!attribute || attribute.computed || attribute.relationship)
				throw new ClientError('@sharded by must name a declared stored attribute', 400);
			if (!declaration.slotFrom && !['ID', 'String', 'Int', 'Float', 'Long', 'Any'].includes(attribute.type))
				throw new ClientError('@sharded by must name a string or number attribute unless slotFrom is provided', 400);
		}
		if (declaration && branches?.has(typeDef.database || 'data'))
			throw new ClientError('Cannot use sharding in application database branches', 400);
		// a bad @rowAccess rule fails the load before the declaration changes the table
		if (typeDef.rowAccess) compileRowAccess(typeDef.rowAccess, typeDef.attributes);
		// with graphql database definitions, this is a declaration that the table should exist and that it
		// should be created if it does not exist
		const quarantined = databaseResidencyBlockReason(typeDef.database || 'data');
		if (quarantined) {
			typeDef.tableClass = loadedDatabases[typeDef.database || 'data']?.[typeDef.table];
			// Defer new tables in this database until a repaired restart; healthy declarations still load.
			if (!typeDef.tableClass) continue;
		}
		const residencyDeadline = Date.now() + 5000;
		for (; !quarantined;) {
			try {
				if (declaration) {
					const database = typeDef.database || 'data';
					const previous = loadedDatabases[database]?.[typeDef.table]?.residency;
					if (previous) assertResidencyEngine(database);
					const resolved = normalizeResidencyPolicy({
						...declaration,
						slots: declaration.slots ?? readResidencyMap(database)?.slots ?? 1024,
					});
					typeDef.residency =
						previous && sameResidencyPolicy(previous, resolved)
							? previous
							: await prepareResidencyDeclaration(database, typeDef.table, declaration);
				}
				typeDef.tableClass = declareTable(typeDef);
				break;
			} catch (error) {
				if (error instanceof ResidencyPlacementError && error.statusCode === 503 && !(error as any).residencyMapBusy) {
					typeDef.tableClass = loadedDatabases[typeDef.database || 'data']?.[typeDef.table];
					if (declaration && !typeDef.tableClass?.residency)
						harperLogger.warn?.(
							`Sharding declaration for ${typeDef.database || 'data'}.${typeDef.table} could not activate: ${error.message}`
						);
					break;
				}
				if (!declaration || !error.residencyMapBusy || Date.now() >= residencyDeadline) throw error;
				await new Promise((resolve) => setTimeout(resolve, 10));
			}
		}
		if (!typeDef.tableClass) continue;
		// after the declaration loop, so a table it left as loaded (quarantined, placement busy) is scoped too
		typeDef.tableClass.setRowAccess?.(typeDef.rowAccess);
		if (getWorkerIndex() === 0) {
			// Post-Phase-2: typeDef.properties is the canonical Record (no .find); read the Array form.
			const pk = (typeDef.attributes as any[])?.find((p) => p.isPrimaryKey)?.name ?? 'id';
			const schemaPart = typeDef.database ? `, schema: ${typeDef.database}` : '';
			harperLogger.info?.(`Initialized table "${typeDef.table}"${schemaPart}, primaryKey: ${pk}`);
		}
		if (typeDef.export) {
			// allow empty string to be used to declare a table on the root path
			if (typeDef.export.name === '') resources.set(dirname(urlPath), typeDef.tableClass);
			else
				resources.set(
					dirname(urlPath) + '/' + (typeDef.export.name || typeDef.type),
					typeDef.tableClass,
					typeDef.export
				);
		}
	}
	function createComputedFrom(computedFrom: string, arg: any, attributes: any) {
		// Create a function from a computed "from" directive. This can look like:
		// @computed(from: "fieldOne + fieldTwo")
		// We use Node's built-in Script class to compile the function and run it in the context of the record object, which allows us to specify the source
		const script = new Script(
			// we use the inner with statement to allow the computed function to access the record object's properties directly as top level names
			// we use the outer with statement with attributes as a fallback so any access to an attribute that isn't defined on the record still returns undefined (instead of a ReferenceError)
			`function computed(attributes) { return function(record) { with(attributes) { with (record) { return ${computedFrom}; } } } } computed;`,
			{
				filename: filePath, // specify the file path and line position for better error messages/debugging
				lineOffset: arg.loc.startToken.line - 1,
				columnOffset: arg.loc.startToken.column,
			}
		);
		return script.runInThisContext()(attributes); // run the script in the context of the current context/global and return the function we defined
	}
}

// useful for testing
export const loadGQLSchema = (content) => processGraphQLSchema(content, null, '<inline-schema>', new Resources());
