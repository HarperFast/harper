/** On the prototypes of the records a table hands out; `marks` answers for a value without one. A copy has neither. */
export const STORED_DATA = Symbol('storedData');
const marks = new WeakMap<object, boolean>();

export function storedDataMark(value: any): boolean | undefined {
	return value[STORED_DATA] ?? marks.get(value);
}

export function isResponseObject(value: any): boolean {
	return Boolean(value?.headers && storedDataMark(value) !== true);
}

/** Unlike an instance, which inherits its table's answer, such a value can be copied. */
export function isMarkedStoredData(value: any): boolean {
	return marks.has(value);
}

/** `value` must not be shared with a reader that could return it as a response: the mark stays on it. */
export function markStoredData<T extends object>(value: T, stored = true): T {
	marks.set(value, stored);
	return value;
}

/** As `value.constructor === Object`, but a record can have an attribute of that name. */
export function isPlainObject(value: any): boolean {
	if (value?.constructor === Object) return true;
	return value != null && Object.hasOwn(value, 'constructor') && Object.getPrototypeOf(value)?.constructor === Object;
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
	return markStoredData(
		prototype === null || typeof value.toJSON === 'function'
			? Object.create(prototype, Object.getOwnPropertyDescriptors(value))
			: { ...value }
	);
}
