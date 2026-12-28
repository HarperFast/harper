/** On the prototypes of the records a table hands out; `marks` answers for a value without one. A copy has neither. */
export const STORED_DATA = Symbol('storedData');
const marks = new WeakMap<object, boolean>();

export function storedDataMark(value: any): boolean | undefined {
	return value[STORED_DATA] ?? marks.get(value);
}

/** A record can have a computed attribute named `headers`, so the prototype is asked first. */
export function isResponseObject(value: any): boolean {
	return value != null && value[STORED_DATA] !== true && Boolean(value.headers) && marks.get(value) !== true;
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

/** A marked copy of a plain object. Anything else is returned as it is: only code can have made it. */
export function markedCopy(value: any, stored = true): any {
	const prototype = Object.getPrototypeOf(value);
	if (prototype !== null && !isPlainObject(value)) return value;
	return markStoredData(
		prototype === null || typeof value.toJSON === 'function'
			? Object.create(prototype, Object.getOwnPropertyDescriptors(value))
			: { ...value },
		stored
	);
}

/**
 * A value read out of a record. The record cache shares it with later reads, which may return it as a response, so a
 * copy takes the mark. `selecting`: a select is still to be applied, and can reach a nested value that has `headers`.
 */
export function storedAttributeValue(value: any, selecting = false): any {
	if (typeof value?.then === 'function') return value.then((value: any) => storedAttributeValue(value, selecting));
	if (selecting ? value == null || typeof value !== 'object' : !value?.headers) return value;
	return storedDataMark(value) === undefined ? markedCopy(value) : value;
}
