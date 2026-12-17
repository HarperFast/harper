/**
 * `@rowAccess`: per-row read and write rules for identity-provider principals, written as conditions in the
 * REST query grammar with `$user.id` and `$user.claims.<name>` standing for the principal's values.
 *
 * A table's rules are parsed and validated once, when the table is declared (`compileRowAccess`), into templates.
 * Each request binds them to its principal (`bindRowAccess`), giving `true` (no restriction), `false` (no row), or a
 * plain condition that search pushes into its query and that get, writes and subscriptions compile to a predicate.
 *
 * Only identity-provider principals are bound. An hdb_user or super_user principal keeps the role's table and
 * attribute permissions alone, which the rules never widen for anyone.
 */

import { ClientError } from '../utility/errors/hdbError.ts';
import { ALTERNATE_COMPARATOR_NAMES, parseQuery, resolveComparator } from './search.ts';

export interface RowAccessDefinition {
	read?: string | string[] | null;
	write?: string | null;
}

/** A parsed rule: a group, a comparison of an attribute, or a comparison of a `$user` value fixed when bound. */
type RuleNode =
	| { kind: 'group'; operator: 'and' | 'or'; nodes: RuleNode[] }
	| { kind: 'attribute'; attribute: string; comparator: string; negated: boolean; value: RuleValue }
	| { kind: 'user'; ref: UserRef; comparator: string; negated: boolean; value: unknown };

type UserRef = { field: 'id' } | { field: 'provider' } | { field: 'claims'; name: string };
type RuleValue = { ref: UserRef } | { literal: unknown } | { list: RuleValue[] };

export interface CompiledRowAccess {
	/** The read rules, ORed; undefined when the table declares none, so reads are not row-scoped. */
	read?: RuleNode[];
	write?: RuleNode;
	/** The source text, for describe and error messages. */
	definition: { read?: string[]; write?: string };
}

/** A bound rule: no restriction, no rows, or a condition in the shape `search()` accepts. */
export type BoundRowAccess = true | false | Record<string, any>;

const USER_PREFIX = '$user.';
const CLAIM_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
/** Synchronous, index-friendly comparators; relationship, full-text and vector conditions are not row rules. */
const ALLOWED_COMPARATORS = new Set(['eq', 'equals', 'ne', 'lt', 'le', 'gt', 'ge', 'in', 'starts_with', 'between']);
const MAX_RULE_LENGTH = 4096;
const MAX_READ_RULES = 32;

function canonicalComparator(raw: string | undefined): { comparator: string; negated: boolean } {
	const resolved = resolveComparator(raw ?? 'equals');
	// `==` stays `eq`, which coerces its value to an untyped attribute's value as a query does
	const comparator =
		resolved.comparator === 'eq' ? 'eq' : (ALTERNATE_COMPARATOR_NAMES[resolved.comparator!] ?? resolved.comparator);
	return { comparator, negated: resolved.negated };
}

function parseUserRef(text: string, rule: string): UserRef {
	const path = text.slice(USER_PREFIX.length);
	if (path === 'id') return { field: 'id' };
	if (path === 'provider') return { field: 'provider' };
	if (path.startsWith('claims.')) {
		const name = path.slice('claims.'.length);
		if (CLAIM_NAME.test(name)) return { field: 'claims', name };
	}
	throw new ClientError(`@rowAccess rule '${rule}': '${text}' is not $user.id, $user.provider or $user.claims.<name>`);
}

function ruleValue(value: unknown, rule: string): RuleValue {
	if (Array.isArray(value)) return { list: value.map((each) => ruleValue(each, rule)) };
	if (typeof value === 'string' && value.startsWith(USER_PREFIX)) return { ref: parseUserRef(value, rule) };
	return { literal: value };
}

function hasRef(value: RuleValue): boolean {
	if ('ref' in value) return true;
	return 'list' in value && value.list.some(hasRef);
}

interface AttributeInfo {
	name: string;
	indexed?: unknown;
	isPrimaryKey?: boolean;
	relationship?: unknown;
	computed?: unknown;
}

function compileNode(condition: any, rule: string, attributes: Map<string, AttributeInfo>): RuleNode {
	if (Array.isArray(condition.conditions)) {
		const operator = condition.operator === 'or' ? 'or' : 'and';
		if (condition.attribute != null) {
			throw new ClientError(`@rowAccess rule '${rule}': relationship conditions are not supported`);
		}
		return { kind: 'group', operator, nodes: condition.conditions.map((c: any) => compileNode(c, rule, attributes)) };
	}
	// `level=gt=1&=lt=5` chains its second bound onto the first condition, which a rule would drop
	if (condition.chainedConditions?.length) {
		throw new ClientError(`@rowAccess rule '${rule}': a chained range is not supported; use =between=`);
	}
	const { comparator, negated } = canonicalComparator(condition.comparator);
	if (!ALLOWED_COMPARATORS.has(comparator)) {
		throw new ClientError(
			`@rowAccess rule '${rule}': comparator '${condition.comparator}' is not supported; use ${[...ALLOWED_COMPARATORS].join(', ')}`
		);
	}
	const isNegated = negated || condition.negated === true;
	const attribute = condition.attribute;
	if (Array.isArray(attribute)) {
		// `$user.claims.role==support` parses as a path whose head is `$user`
		if (attribute[0] === '$user') {
			const ref = parseUserRef(attribute.join('.'), rule);
			const value = ruleValue(condition.value, rule);
			if (hasRef(value)) throw new ClientError(`@rowAccess rule '${rule}': compare a $user value to a literal`);
			// `=in=admin` is a list of one, so its negation excludes `admin` rather than matching it
			const literal = comparator === 'in' && !Array.isArray(condition.value) ? [condition.value] : condition.value;
			checkBetween(comparator, literal, rule, false, isNegated);
			return { kind: 'user', ref, comparator, negated: isNegated, value: literal };
		}
		throw new ClientError(
			`@rowAccess rule '${rule}': '${attribute.join('.')}' is a nested path or relationship, which a rule cannot use`
		);
	}
	if (typeof attribute !== 'string' || attribute === '') {
		throw new ClientError(`@rowAccess rule '${rule}': every condition needs an attribute`);
	}
	const info = attributes.get(attribute);
	if (!info) throw new ClientError(`@rowAccess rule '${rule}': '${attribute}' is not an attribute of the table`);
	if (info.relationship || info.computed) {
		throw new ClientError(`@rowAccess rule '${rule}': '${attribute}' is a relationship or computed attribute`);
	}
	if (!info.indexed && !info.isPrimaryKey) {
		// a subscription's routing, and every scoped search, read rule attributes from an index
		throw new ClientError(`@rowAccess rule '${rule}': '${attribute}' must be @indexed`);
	}
	// parsed first, so an unknown $user reference is reported as one rather than as a malformed range
	const value = ruleValue(condition.value, rule);
	checkBetween(comparator, condition.value, rule, true, isNegated);
	return { kind: 'attribute', attribute, comparator, negated: isNegated, value };
}

/**
 * `=between=` takes a low and a high, or, comparing an attribute, one claim that holds both; anything else fails the
 * load rather than every scoped request. `$user.id` and `$user.provider` are single values, so they cannot be a range.
 * A range with a bound from `$user` is never negated: whether it is empty depends on the attribute's ordering, which a
 * claim can get wrong (`['2', '10']` is empty for a string), and the negation of an empty range is every row.
 */
function checkBetween(comparator: string, value: unknown, rule: string, attributeTerm: boolean, negated: boolean) {
	if (comparator !== 'between') return;
	if (attributeTerm && negated && (Array.isArray(value) ? value.some(isUserRefText) : isUserRefText(value))) {
		throw new ClientError(`@rowAccess rule '${rule}': =not_between= cannot take a bound from $user`);
	}
	if (Array.isArray(value) && value.length === 2) return;
	if (attributeTerm && typeof value === 'string' && value.startsWith(USER_PREFIX + 'claims.')) return;
	const or = attributeTerm && !negated ? ', or one $user.claims value that holds both' : '';
	throw new ClientError(`@rowAccess rule '${rule}': =between= takes two values, as (low,high)${or}`);
}

function isUserRefText(value: unknown): boolean {
	return typeof value === 'string' && value.startsWith(USER_PREFIX);
}

function compileRule(rule: unknown, attributes: Map<string, AttributeInfo>): RuleNode {
	if (typeof rule !== 'string' || rule.trim() === '')
		throw new ClientError('@rowAccess rules must be non-empty strings');
	if (rule.length > MAX_RULE_LENGTH)
		throw new ClientError(`@rowAccess rules must be at most ${MAX_RULE_LENGTH} characters`);
	const parsed: any = parseQuery(rule, null);
	if (parsed instanceof URLSearchParams) {
		// `attr=value` pairs alone, which the parser leaves as search parameters: strict equality, ANDed
		const nodes: RuleNode[] = [];
		for (const [attribute, value] of parsed) {
			nodes.push(compileNode({ attribute, comparator: 'equals', value }, rule, attributes));
		}
		if (nodes.length === 0) throw new ClientError(`@rowAccess rule '${rule}' has no conditions`);
		return nodes.length === 1 ? nodes[0] : { kind: 'group', operator: 'and', nodes };
	}
	for (const option of ['select', 'limit', 'offset', 'sort', 'explain'] as const) {
		if (parsed[option] !== undefined) {
			throw new ClientError(`@rowAccess rule '${rule}': ${option}() is not a condition`);
		}
	}
	const conditions = parsed.conditions ?? [];
	if (conditions.length === 0) throw new ClientError(`@rowAccess rule '${rule}' has no conditions`);
	return compileNode({ operator: parsed.operator, conditions }, rule, attributes);
}

let rulesVersion = 0;

/** Moves whenever a table's `@rowAccess` rules change; a live subscription admitted under other rules ends. */
export function rowAccessRulesVersion(): number {
	return rulesVersion;
}

export function noteRowAccessRulesChanged(): void {
	rulesVersion++;
}

/**
 * Validates and parses a table's `@rowAccess` definition. Throws `ClientError` naming the rule at fault, so a schema
 * with a bad rule fails to load rather than leaving the table unscoped.
 */
export function compileRowAccess(
	definition: RowAccessDefinition | null | undefined,
	attributes: Iterable<AttributeInfo>
): CompiledRowAccess | undefined {
	if (definition == null) return undefined;
	if (typeof definition !== 'object') throw new ClientError('@rowAccess takes read and write arguments');
	const byName = new Map<string, AttributeInfo>();
	for (const attribute of attributes) byName.set(attribute.name, attribute);
	const compiled: CompiledRowAccess = { definition: {} };
	if (definition.read != null) {
		const rules = Array.isArray(definition.read) ? definition.read : [definition.read];
		if (rules.length === 0) throw new ClientError('@rowAccess read needs at least one rule');
		if (rules.length > MAX_READ_RULES)
			throw new ClientError(`@rowAccess read may list at most ${MAX_READ_RULES} rules`);
		compiled.read = rules.map((rule) => compileRule(rule, byName));
		compiled.definition.read = rules as string[];
	}
	if (definition.write != null) {
		compiled.write = compileRule(definition.write, byName);
		compiled.definition.write = definition.write;
	}
	if (!compiled.read && !compiled.write) throw new ClientError('@rowAccess needs a read or a write rule');
	return compiled;
}

export function isRowScopedUser(user: any): boolean {
	return user?._identityProvider === true;
}

const MISSING = Symbol('missing');

function resolveRef(ref: UserRef, user: any): unknown {
	const claims = user?.claims;
	const value =
		ref.field === 'id'
			? user?.id
			: ref.field === 'provider'
				? user?.provider
				: claims != null && Object.hasOwn(claims, ref.name)
					? claims[ref.name]
					: undefined;
	return value == null ? MISSING : value;
}

function isScalar(value: unknown): value is string | number | boolean {
	return (
		typeof value === 'string' || typeof value === 'boolean' || (typeof value === 'number' && Number.isFinite(value))
	);
}

/** The value a template binds to, or MISSING when a reference is absent, null or not a usable value. */
function bindValue(value: RuleValue, user: any): unknown {
	if ('literal' in value) return value.literal;
	if ('ref' in value) {
		const resolved = resolveRef(value.ref, user);
		if (resolved === MISSING) return MISSING;
		if (Array.isArray(resolved)) return resolved.every(isScalar) ? resolved : MISSING;
		return isScalar(resolved) ? resolved : MISSING;
	}
	const list: unknown[] = [];
	for (const each of value.list) {
		const bound = bindValue(each, user);
		if (bound === MISSING) continue; // a missing member of a list matches nothing, so it drops out
		list.push(bound);
	}
	return list;
}

function refersToList(value: RuleValue, user: any): boolean {
	if ('ref' in value) return Array.isArray(resolveRef(value.ref, user));
	return 'list' in value && value.list.some((each) => refersToList(each, user));
}

function appliesTo(userValue: unknown, comparator: string, literal: unknown): boolean {
	switch (comparator) {
		case 'lt':
		case 'le':
		case 'gt':
		case 'ge':
			return isNumeric(userValue) && isNumeric(literal);
		case 'between':
			return Array.isArray(literal) && literal.length === 2 && [userValue, ...literal].every(isNumeric);
		case 'starts_with':
			return typeof userValue === 'string';
		case 'in':
			return Array.isArray(literal);
		default:
			return true;
	}
}

/** A finite number, or a string spelling one: `Number` would also take a boolean or a blank string as 0 or 1. */
function isNumeric(value: unknown): boolean {
	if (typeof value === 'number') return Number.isFinite(value);
	return typeof value === 'string' && value.trim() !== '' && Number.isFinite(Number(value));
}

function compareUserValue(userValue: unknown, comparator: string, literal: unknown): boolean {
	const matches = (one: unknown): boolean => {
		switch (comparator) {
			case 'eq':
			case 'equals':
				return String(one) === String(literal);
			case 'ne':
				return String(one) !== String(literal);
			case 'in':
				return Array.isArray(literal) && literal.some((each) => String(each) === String(one));
			case 'starts_with':
				return typeof one === 'string' && one.startsWith(String(literal));
			case 'lt':
				return Number(one) < Number(literal);
			case 'le':
				return Number(one) <= Number(literal);
			case 'gt':
				return Number(one) > Number(literal);
			case 'ge':
				return Number(one) >= Number(literal);
			case 'between':
				return Array.isArray(literal) && Number(one) >= Number(literal[0]) && Number(one) <= Number(literal[1]);
			default:
				return false;
		}
	};
	if (!Array.isArray(userValue)) return matches(userValue);
	// an array-valued claim matches when any element does, as an array-valued attribute does in a query; any other
	// comparison against a list fails closed, since `some` would let `!=` match a list that holds the value
	return (comparator === 'eq' || comparator === 'equals' || comparator === 'in') && userValue.some(matches);
}

/**
 * `attr=between=$user.claims.<name>`, where the claim is the whole range: anything but a pair of bounds fails closed,
 * since the search rejects a range that is not a pair, and opens one at a missing or empty bound.
 */
function bindClaimRange(node: Extract<RuleNode, { kind: 'attribute' }>, user: any): BoundRowAccess {
	const bounds = bindValue(node.value, user);
	if (!Array.isArray(bounds) || bounds.length !== 2) return false;
	const low = bounds[0];
	const high = bounds[1];
	if (!isRangeBound(low) || !isRangeBound(high)) return false;
	return { attribute: node.attribute, comparator: 'between', value: [low, high] };
}

function isRangeBound(value: unknown): boolean {
	return (typeof value === 'string' && value !== '') || (typeof value === 'number' && Number.isFinite(value));
}

function bindNode(node: RuleNode, user: any): BoundRowAccess {
	if (node.kind === 'user') {
		const resolved = resolveRef(node.ref, user);
		if (resolved === MISSING) return false;
		// a value no comparison applies to (an object, or a list compared by other than membership) fails the term
		// closed before any negation, which would otherwise turn the failed comparison into a match; a negated list
		// claim fails too, as in an attribute term
		const comparable = Array.isArray(resolved)
			? !node.negated &&
				resolved.every(isScalar) &&
				(node.comparator === 'eq' || node.comparator === 'equals' || node.comparator === 'in')
			: isScalar(resolved);
		if (!comparable || !appliesTo(resolved, node.comparator, node.value)) return false;
		const result = compareUserValue(resolved, node.comparator, node.value);
		return node.negated ? !result : result;
	}
	if (node.kind === 'attribute') {
		if (node.comparator === 'between') {
			// refused when the rule loads (checkBetween), as the negation of a range a claim leaves empty is every row
			if (node.negated && hasRef(node.value)) return false;
			if ('ref' in node.value) return bindClaimRange(node, user);
		}
		// negating a list claim would match every row the list leaves out, all of them when it is empty
		if (node.negated && refersToList(node.value, user)) return false;
		if ('list' in node.value) {
			for (const each of node.value.list) {
				const member = bindValue(each, user);
				// a list or object would nest in the list, or change a range's arity
				if (member !== null && typeof member === 'object') return false;
				// a missing member may drop out of a plain `in` list; anywhere else (a negated list, a range bound) it
				// would widen or break the term
				if (member === MISSING && (node.negated || node.comparator !== 'in')) return false;
				// a range bound from $user is held to a one-claim range's: an empty string would open the range
				if (node.comparator === 'between' && 'ref' in each && !isRangeBound(member)) return false;
			}
		}
		const bound = bindValue(node.value, user);
		if (bound === MISSING) return false;
		let comparator = node.comparator;
		let value = bound;
		if (Array.isArray(value) && 'ref' in node.value) {
			// an array-valued reference: equality means membership; any other comparison against a list fails closed
			if (comparator === 'equals' || comparator === 'eq') comparator = 'in';
			else if (comparator !== 'in') return false;
		}
		if (comparator === 'in') {
			const values = Array.isArray(value) ? [...new Set(value)] : [value];
			if (values.length === 0) return node.negated;
			// a negated `in` keeps the comparator, which the search only accepts with a list
			value = values;
			if (!node.negated) {
				// equalities each use the attribute's index, where the planner reads every row for an `in`
				const equalities = values.map((each) => ({ attribute: node.attribute, comparator: 'eq', value: each }));
				return equalities.length === 1 ? equalities[0] : { operator: 'or', conditions: equalities };
			}
		}
		const condition: Record<string, any> = { attribute: node.attribute, comparator, value };
		if (node.negated) condition.negated = true;
		return condition;
	}
	const isOr = node.operator === 'or';
	const conditions: Record<string, any>[] = [];
	for (const child of node.nodes) {
		const bound = bindNode(child, user);
		if (bound === true) {
			if (isOr) return true;
			continue;
		}
		if (bound === false) {
			if (isOr) continue;
			return false;
		}
		conditions.push(bound);
	}
	if (conditions.length === 0) return !isOr;
	if (conditions.length === 1) return conditions[0];
	return { operator: node.operator, conditions };
}

const principalKeys = new WeakMap<object, { id: unknown; provider: unknown; key: string }>();

/**
 * What binding reads from `user`, as a string: equal for every copy of one principal, since a request gets its own
 * copy from the auth cache or rebuilds it from a session. Kept per claims object, which the auth cache's copies share.
 */
export function rowAccessPrincipalKey(user: any): string {
	const claims = user.claims;
	if (claims == null || typeof claims !== 'object')
		return JSON.stringify([user.provider ?? null, user.id, claims ?? null]);
	let entry = principalKeys.get(claims);
	if (entry === undefined || entry.id !== user.id || entry.provider !== user.provider)
		principalKeys.set(
			claims,
			(entry = { id: user.id, provider: user.provider, key: JSON.stringify([user.provider ?? null, user.id, claims]) })
		);
	return entry.key;
}

/**
 * Binds `rules` to `user`. `read` rules are ORed; a `write` rule is one rule. The result is `true` when the user is
 * not row-scoped, or when the table has no rule of that kind.
 */
export function bindRowAccess(
	compiled: CompiledRowAccess | undefined,
	kind: 'read' | 'write',
	user: any
): BoundRowAccess {
	if (!compiled || !isRowScopedUser(user)) return true;
	if (kind === 'write') return compiled.write ? bindNode(compiled.write, user) : true;
	if (!compiled.read) return true;
	return bindNode({ kind: 'group', operator: 'or', nodes: compiled.read }, user);
}
