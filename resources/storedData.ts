/**
 * Whether a value came out of a table, so that what its attributes are called means nothing to HTTP. Tables define it
 * on the prototypes of the records they hand out; a spread or `Object.assign` copy does not carry it.
 */
export const STORED_DATA = Symbol('storedData');

/** `headers` marks a value that code returned as a response, but on a stored record it is an attribute like any other. */
export function isResponseObject(value: any): boolean {
	return Boolean(value?.headers && value[STORED_DATA] !== true);
}

/** By prototype, as a record can have an attribute named `constructor`. */
export function isPlainObject(value: any): boolean {
	return value != null && Object.getPrototypeOf(value) === Object.prototype;
}

/** `value` must be held by nothing else: the mark stays on it. */
export function markStoredData<T extends object>(value: T, stored = true): T {
	return Object.defineProperty(value, STORED_DATA, { value: stored });
}

/**
 * A value read out of a record. The record cache shares it with later reads, which may return it as a response, so a
 * copy takes the mark.
 */
export function storedAttributeValue(value: any): any {
	return value?.headers && value[STORED_DATA] === undefined && isPlainObject(value)
		? markStoredData({ ...value })
		: value;
}
