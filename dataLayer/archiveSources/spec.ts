import { ClientError } from '../../utility/errors/hdbError.ts';

// a field's name is echoed only when it looks like one: a pasted key or token can arrive as a name too
const FIELD_NAME = /^[a-z][a-z0-9_]{0,31}$/;

/** Refuses a field `path` does not take, never echoing a value. */
export function assertOnlyFields(raw: Record<string, unknown>, fields: readonly string[], path = 'source'): void {
	for (const field of Object.keys(raw)) {
		if (!fields.includes(field)) {
			const named = FIELD_NAME.test(field)
				? `'${path}.${field}' is not a field`
				: `'${path}' has a field it does not take`;
			throw new ClientError(`${named}; it takes ${fields.map((name) => `'${name}'`).join(', ')}`);
		}
	}
}

export function requireString(value: unknown, name: string, pattern?: RegExp, hint?: string): string {
	if (typeof value !== 'string' || value.length === 0 || (pattern && !pattern.test(value))) {
		throw new ClientError(`'${name}' must be ${hint ?? 'a non-empty string'}`);
	}
	return value;
}

export function requireObject(value: unknown, name: string): Record<string, unknown> {
	if (value === null || typeof value !== 'object' || Array.isArray(value)) {
		throw new ClientError(`'${name}' must be an object`);
	}
	return value as Record<string, unknown>;
}
