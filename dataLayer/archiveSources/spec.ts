import { ClientError } from '../../utility/errors/hdbError.ts';

/** Refuses a field this source does not take, naming the field but never echoing its value. */
export function assertOnlyFields(raw: Record<string, unknown>, fields: readonly string[], path = 'source'): void {
	for (const field of Object.keys(raw)) {
		if (!fields.includes(field)) {
			throw new ClientError(
				`'${path}.${field}' is not a field of a '${raw.type ?? path}' source; it takes ${fields.map((name) => `'${name}'`).join(', ')}`
			);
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
