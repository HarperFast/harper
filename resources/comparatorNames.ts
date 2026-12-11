/**
 * Comparator spellings, kept apart from search.ts so a module search.ts loads (the MCP schemas) can read them
 * while search.ts is still initializing.
 */
import { FULL_TEXT_POSITIVE_COMPARATORS } from './indexes/fullTextQueryProtocol.ts';

export const ALTERNATE_COMPARATOR_NAMES: Record<string, string> = {
	'eq': 'equals',
	'greater_than': 'gt',
	'greaterThan': 'gt',
	'greater_than_equal': 'ge',
	'greaterThanEqual': 'ge',
	'less_than': 'lt',
	'lessThan': 'lt',
	'less_than_equal': 'le',
	'lessThanEqual': 'le',
	'not_equal': 'ne',
	'notEqual': 'ne',
	'equal': 'equals',
	'sw': 'starts_with',
	'startsWith': 'starts_with',
	'ew': 'ends_with',
	'endsWith': 'ends_with',
	'ct': 'contains',
	'includes': 'in',
	'>': 'gt',
	'>=': 'ge',
	'<': 'lt',
	'<=': 'le',
	'...': 'between',
};

// Base comparators that accept the `not_` prefix to produce a negated form.
// `not_equal` is an existing alias for `ne` and keeps its existing semantics.
export const NEGATABLE_BASE_COMPARATORS = new Set([
	'in',
	'between',
	'starts_with',
	'ends_with',
	'contains',
	'equals',
	...FULL_TEXT_POSITIVE_COMPARATORS,
]);
