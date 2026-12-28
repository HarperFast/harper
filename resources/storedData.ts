/**
 * Whether a value came out of a table, so that what its attributes are called means nothing to HTTP. Tables define it
 * on the prototypes of the records they hand out; `marks` answers for a value that has no such prototype. A spread or
 * `Object.assign` copy has neither.
 */
export const STORED_DATA = Symbol('storedData');
const marks = new WeakMap<object, boolean>();

/** The table's answer for a value it handed out, undefined for any other value. */
export function storedDataMark(value: any): boolean | undefined {
	return value[STORED_DATA] ?? marks.get(value);
}

export function isResponseObject(value: any): boolean {
	return Boolean(value?.headers && storedDataMark(value) !== true);
}

/** `value` must not be shared with a reader that could return it as a response: the mark stays on it. */
export function markStoredData<T extends object>(value: T, stored = true): T {
	marks.set(value, stored);
	return value;
}

/**
 * Whether no class made this object. Its own `constructor` can be a stored attribute, and what a replication decoder
 * returns inherits from a bare `{}`.
 */
export function isPlainObject(value: any): boolean {
	if (value === null || typeof value !== 'object') return false;
	const prototype = Object.getPrototypeOf(value);
	return (
		prototype === Object.prototype ||
		(prototype !== null &&
			Object.getPrototypeOf(prototype) === Object.prototype &&
			!Object.hasOwn(prototype, 'constructor'))
	);
}

/**
 * A value read out of a record. The record cache shares it with later reads, which may return it as a response, so a
 * copy takes the mark. An instance of a class is left as it is: only code can have put one there.
 */
export function storedAttributeValue(value: any): any {
	if (typeof value?.then === 'function') return value.then(storedAttributeValue);
	if (!value?.headers || storedDataMark(value) !== undefined) return value;
	const prototype = Object.getPrototypeOf(value);
	if (prototype !== null && !isPlainObject(value)) return value;
	return markStoredData(Object.create(prototype, Object.getOwnPropertyDescriptors(value)));
}
