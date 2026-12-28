import { ClientError } from '../utility/errors/hdbError.ts';
import * as crdtOperations from './crdt.ts';
import { Blob } from './blob.ts';
import * as harperLogger from '../utility/logging/harper_logger.ts';
import { isDeepStrictEqual } from 'node:util';

export const ASSERT_TRACKED_WRITABLE = Symbol('assert-tracked-writable');
export const GET_TRACKED_WRITE_GENERATION = Symbol('get-tracked-write-generation');
const EXACT_NUMBER_DELTA = Symbol('exact-number-delta');
const TRACKED_STATE = Symbol('tracked-state');
const DECLARED_ACCESSORS = Symbol('declared-accessors');
const RESOLVED_ACCESSORS = Symbol('resolved-accessors');
// the largest integer magnitude a number holds exactly, the bound for converting a bigint to a number attribute
const MAX_EXACT_INTEGER = 2n ** 53n;

function exactNumber(name: string, value: bigint) {
	if (value > MAX_EXACT_INTEGER || value < -MAX_EXACT_INTEGER)
		throw new ClientError(`${name} must be a number, and ${value} can not be converted to one exactly`);
	return Number(value);
}

function stateOf(value) {
	return value[TRACKED_STATE] ?? value;
}

function assertWritable(target, generation?) {
	stateOf(target)[ASSERT_TRACKED_WRITABLE]?.(generation);
}

// like Object.create(null), but V8 keeps its instances in fast mode
function ChangeSet() {}
ChangeSet.prototype = Object.create(null);

function getChanges(target) {
	target = stateOf(target);
	assertWritable(target);
	let changes = target.getChanges();
	if (!changes) {
		changes = new ChangeSet();
		target._setChanges(changes);
	}
	return changes;
}
/**
 *	A tracked class cacheable, (potentially) frozen read-only record, designed to facilitate record updates,
 *	and tracks property (and sub-object/array) changes so that on commit, any property changes can be written as part of
 *	the commit. This will also track specific updates so can record information in CRDTs.
 */
/**
 * assignObjectAccessors add methods to the prototype of the provided Target class to make
 * it a tracked object.
 * @param Target Class to add accessors to
 * @param typeDef Type definition for determining property
 */
export function assignTrackedAccessors(Target, typeDef) {
	const prototype = Target.prototype;
	const isNested = prototype === GenericTrackedObject.prototype || prototype instanceof GenericTrackedObject;
	const descriptors = Object.create(null);
	const numberAttributes = new Set<string>();
	let resolved;
	// Read the Array form. `typeDef.properties` is now a Record<string, JsonSchemaFragment>
	// after the schema-metadata alignment; iterating it with for...of would throw.
	// For typeDefs that only carry the Record (e.g. a programmatic Resource that declared
	// `static properties` without populating `attributes`), synthesize a minimal Array by
	// projecting the Record keys so the tracked accessors still bind something.
	const attributes =
		typeDef.attributes ||
		(typeDef.properties
			? Object.entries(typeDef.properties).map(([name, frag]) => ({ name, ...(frag as object) }))
			: []);
	for (const attribute of attributes) {
		const name = attribute.name;
		let set;
		let descriptor;
		if (attribute.resolve) {
			descriptor = {
				get() {
					return attribute.resolve(this, this.getContext?.());
				},
				set(related) {
					// Unlike the struct-prototype accessor (which tolerates a stored collision so a record can
					// still load), this is a user assignment to a resolved attribute, and a read-only resolver
					// (a scalar @computed has no attribute.set) has nowhere to put it (harper#2359).
					if (!attribute.set) throw new ClientError(`${name} is a computed attribute and can not be assigned`);
					assertWritable(this);
					return attribute.set(this, related);
				},
				configurable: true,
			};
			(resolved ??= Object.create(null))[name] = descriptor;
		} else {
			switch (attribute.type) {
				case 'String':
					set = function (value) {
						if (!(typeof value === 'string' || (value == null && attribute.nullable !== false)))
							throw new ClientError(`${name} must be a string, attempt to assign ${value}`);
						getChanges(this)[name] = value;
					};
					break;
				case 'ID':
					set = function (value) {
						if (!(
							typeof value === 'string' ||
							(value?.length > 0 && value.every?.((value) => typeof value === 'string')) ||
							(value == null && attribute.nullable !== false)
						))
							throw new ClientError(`${name} must be a string, attempt to assign ${value}`);
						getChanges(this)[name] = value;
					};
					break;
				case 'Float':
				case 'Number':
					numberAttributes.add(name);
					set = function (value) {
						let scalarValue = value?.__op__ ? value.value : value;
						if (typeof scalarValue === 'bigint') {
							scalarValue = exactNumber(name, scalarValue);
							value = value.__op__ ? { ...value, value: scalarValue } : scalarValue;
						}
						if (!(typeof scalarValue === 'number' || (value == null && attribute.nullable !== false)))
							throw new ClientError(`${name} must be a number, attempt to assign ${scalarValue}`);
						getChanges(this)[name] = value;
					};
					break;
				case 'Int':
					numberAttributes.add(name);
					set = function (value) {
						let scalarValue = value?.__op__ ? value.value : value;
						if (typeof scalarValue === 'bigint') {
							scalarValue = exactNumber(name, scalarValue);
							value = value.__op__ ? { ...value, value: scalarValue } : scalarValue;
						}
						if (!(scalarValue >> 0 === scalarValue || (value == null && attribute.nullable !== false))) {
							if (typeof scalarValue === 'number' && Math.abs((scalarValue >> 0) - scalarValue) <= 1) {
								// if it just needs to be rounded, do the conversion without complaining
								scalarValue = Math.round(scalarValue);
								value = value?.__op__ ? { ...value, value: scalarValue } : scalarValue;
							} else
								throw new ClientError(
									`${name} must be an integer between -2147483648 and 2147483647, attempt to assign ${value}`
								);
						}
						getChanges(this)[name] = value;
					};
					break;
				case 'Long':
					numberAttributes.add(name);
					set = function (value) {
						let scalarValue = value?.__op__ ? value.value : value;
						if (typeof scalarValue === 'bigint') {
							scalarValue = exactNumber(name, scalarValue);
							value = value.__op__ ? { ...value, value: scalarValue } : scalarValue;
						}
						if (!(
							(Math.round(scalarValue) === scalarValue && Math.abs(scalarValue) <= 9007199254740992) ||
							(value == null && attribute.nullable !== false)
						)) {
							if (typeof scalarValue === 'number' && Math.abs(scalarValue) <= 9007199254740992) {
								// if it just needs to be rounded, do the conversion without complaining
								scalarValue = Math.round(scalarValue);
								value = value?.__op__ ? { ...value, value: scalarValue } : scalarValue;
							} else
								throw new ClientError(
									`${name} must be an integer between -9007199254740992 and 9007199254740992, attempt to assign ${value}`
								);
						}
						getChanges(this)[name] = value;
					};
					break;
				case 'BigInt':
					set = function (value) {
						let scalarValue = value?.__op__ ? value.value : value;
						if (!(typeof scalarValue === 'bigint' || (value == null && attribute.nullable !== false))) {
							if (typeof scalarValue === 'string' || typeof scalarValue === 'number') {
								scalarValue = BigInt(scalarValue);
								if (value?.__op__) value.value = scalarValue;
								else value = scalarValue;
							} else throw new ClientError(`${name} must be a number, attempt to assign ${value}`);
						}
						getChanges(this)[name] = value;
					};
					break;
				case 'Boolean':
					set = function (value) {
						if (!(typeof value === 'boolean' || (value == null && attribute.nullable !== false)))
							throw new ClientError(`${name} must be a boolean, attempt to assign ${value}`);
						getChanges(this)[name] = value;
					};
					break;
				case 'Date':
					set = function (value) {
						if (!(value instanceof Date || (value == null && attribute.nullable !== false))) {
							if (typeof value === 'string' || typeof value === 'number') value = new Date(value);
							else throw new ClientError(`${name} must be a Date, attempt to assign ${value}`);
						}
						getChanges(this)[name] = value;
					};
					break;
				case 'Bytes':
					set = function (value) {
						if (!(value instanceof Uint8Array || (value == null && attribute.nullable !== false)))
							throw new ClientError(`${name} must be a Buffer or Uint8Array, attempt to assign ${value}`);
						getChanges(this)[name] = value;
					};
					break;
				case 'Blob':
					set = function (value) {
						if (!(value instanceof Blob || (value == null && attribute.nullable !== false)))
							throw new ClientError(`${name} must be a Blob, attempt to assign ${value}`);
						getChanges(this)[name] = value;
					};
					break;
				case 'Any':
				case undefined:
					set = function (value) {
						getChanges(this)[name] = value;
					};
					break;
				default: // for all user defined types, they must at least be an object
					set = function (value) {
						if (!(typeof value === 'object' || (value == null && attribute.nullable !== false)))
							throw new ClientError(`${name} must be an object, attempt to assign ${value}`);
						getChanges(this)[name] = value;
					};
			}
			descriptor = {
				get() {
					let changes = this.getChanges?.();
					if (changes && name in changes) {
						const value = changes[name];
						return isOperation(value) ? resolveOperation(value, this.getRecord()?.[name]) : value;
					}
					const sourceValue = this.getRecord()?.[name];
					if (sourceValue && typeof sourceValue === 'object') {
						const updatedValue = trackObject(sourceValue, attribute, this);
						// a Date, Bytes or Blob comes back untracked; caching it would make the read a change
						if (updatedValue !== sourceValue) {
							if (!changes) {
								this._setChanges((changes = new ChangeSet()));
							}
							return (changes[name] = updatedValue);
						}
						return readCopy(this, name, sourceValue);
					}
					return sourceValue;
				},
				set,
				enumerable: !isNested, // for-in would list the declared names a nested object does not hold
				configurable: true, // we need to be able to reconfigure these as schemas change (attributes can be added/removed at runtime)
			};
		}
		(descriptor.get as any).isAttribute = true;
		descriptors[name] = descriptor;
		if (
			!(name in prototype) ||
			// this means that we are re-defining an attribute accessor (which is fine)
			(Object.getOwnPropertyDescriptor(prototype, name)?.get as any)?.isAttribute
		) {
			Object.defineProperty(prototype, name, descriptor);
		}
	}
	for (const name of Object.getOwnPropertyNames(prototype)) {
		if ((Object.getOwnPropertyDescriptor(prototype, name).get as any)?.isAttribute && !(name in descriptors))
			delete prototype[name];
	}
	setMethod(TRACKED_STATE, undefined);
	setMethod(DECLARED_ACCESSORS, descriptors);
	setMethod(RESOLVED_ACCESSORS, resolved);
	setMethod('getProperty', function (name) {
		if (this[TRACKED_STATE] || hasOwnChange(this, name)) return this[name];
		const descriptor = descriptors[name];
		if (descriptor) {
			return descriptor.get.call(this);
		}
		return getUndeclaredProperty(this, name);
	});
	setMethod('set', function (name, value) {
		const descriptor = descriptors[name];
		if (descriptor) descriptor.set.call(this, value);
		else {
			if (typeDef.sealed) throw new ClientError('Can not add a property to a sealed table schema');
			getChanges(this)[name] = value;
		}
		removeOwnProperty(stateOf(this), name);
	});
	setMethod('deleteProperty', function (name) {
		if (this[TRACKED_STATE]) {
			delete this[name];
			return;
		}
		getChanges(this)[name] = undefined;
		removeOwnProperty(this, name);
	});
	setMethod(EXACT_NUMBER_DELTA, function (name, value) {
		return numberAttributes.has(name) ? exactNumber(name, value) : value;
	});
	setMethod('toJSON', function () {
		const target = stateOf(this);
		const changes = target.getChanges?.();
		let copiedSource = copyWithoutDeletedKeys(target);
		for (const key in changes) {
			// copy the source first so we have properties in the right order and can override them
			if (!copiedSource) copiedSource = { ...target.getRecord() };
			let value = changes[key];
			if (isOperation(value)) value = resolveOperation(value, copiedSource[key]);
			setField(copiedSource, key, value); // let recursive calls to toJSON handle sub-objects
		}
		for (const key of Object.keys(target)) {
			if (!hasOwnChange(target, key)) continue;
			if (!copiedSource) copiedSource = { ...target.getRecord() };
			copiedSource[key] = target[key];
		}
		return copiedSource || target.getRecord();
	});
	if (!prototype.get) setMethod('get', prototype.getProperty);
	if (!prototype.delete) setMethod('delete', prototype.deleteProperty);
	if (!prototype.then) setMethod('then', null); // this is a shortcut to avoid the proxy for then, which is called frequently to determine if an object is a promise
	function setMethod(name, method) {
		Object.defineProperty(prototype, name, {
			value: method,
			configurable: true,
		});
	}
	if (isNested) return;
	// walk the prototype chain and set the prototype of the last object to the proxy that forwards to get
	let lastPrototype = prototype;
	do {
		const nextPrototype = Object.getPrototypeOf(lastPrototype);
		if (nextPrototype === Object.prototype) {
			Object.setPrototypeOf(lastPrototype, getOnMissingProperty);
			break;
		}
		lastPrototype = nextPrototype;
	} while (lastPrototype && lastPrototype !== getOnMissingProperty);
}
const ObjectPrototype = Object.prototype;
// Here we define a proxy that will handle any missing property access as a getter, that will attempt
// get the property value from the tracked object's changes or record. This is set as a prototype of
// Table/Resource instances, so that any property access will be intercepted by the proxy and the value
// will be returned from the changes or record.
const getOnMissingProperty = new Proxy({}, { get: getProxiedProperty });
function getProxiedProperty(target, name, receiver) {
	if (typeof name === 'string') {
		if (name === 'then' || name === 'getRecord' || name === 'getChanges') return undefined; // shortcut
		if (ObjectPrototype[name]) return ObjectPrototype[name];
		return getUndeclaredProperty(receiver, name);
	}
}
function getUndeclaredProperty(receiver, name: string) {
	let changes = receiver.getChanges?.();
	if (changes && name in changes) {
		const value = changes[name];
		return isOperation(value) ? resolveOperation(value, receiver.getRecord?.()?.[name]) : value;
	}
	const sourceValue = receiver.getRecord?.()?.[name];
	if (sourceValue && typeof sourceValue === 'object') {
		const updatedValue = trackObject(sourceValue, undefined, receiver);
		if (updatedValue !== sourceValue) {
			if (!changes) {
				changes = new ChangeSet();
				receiver._setChanges(changes);
			}
			changes[name] = updatedValue;
			return updatedValue;
		}
		return readCopy(receiver, name, sourceValue);
	}
	return sourceValue;
}
// a nested object read from the record is data, whatever its keys are named
function isOperation(value): boolean {
	return typeof value === 'object' && value !== null && value[TRACKED_STATE] === undefined && Boolean(value.__op__);
}
// through the registry, like the apply path: a patch can carry a plain `{ __op__, value }` envelope
function resolveOperation(operation, sourceValue) {
	if (operation.__op__ === 'add') return crdtOperations.addValues(sourceValue, operation.value);
	const apply = crdtOperations.operations[operation.__op__];
	if (!apply) return operation;
	const scratch = { value: sourceValue };
	apply(scratch, 'value', operation);
	return scratch.value;
}
const readCopies = new WeakMap<object, Map<string, { source: any; copy: any }>>();
/**
 * A Date or Bytes value read from the record, as a copy: these mutate in place but are not tracked, so
 * an edit must not reach the stored record (the commit base) without being in the patch. The copy is
 * kept per instance and property while the record value is the same, so repeated reads return the
 * same object. Reassigning the value saves it.
 */
function readCopy(owner: any, name: string, sourceValue: any) {
	let copy;
	const isDate = sourceValue instanceof Date;
	if (!isDate && !(sourceValue instanceof Uint8Array)) return sourceValue;
	let copies = readCopies.get(owner);
	const cached = copies?.get(name);
	if (cached?.source === sourceValue) return cached.copy;
	if (isDate) copy = new Date(sourceValue.getTime());
	else copy = Uint8Array.prototype.slice.call(sourceValue);
	if (!copies) readCopies.set(owner, (copies = new Map()));
	copies.set(name, { source: sourceValue, copy });
	return copy;
}
function trackObject(sourceObject: any, typeDef?: any, writableOwner?: any) {
	// lazily instantiate in case of recursive structures
	let TrackedObject;
	switch (Array.isArray(sourceObject) ? Array : isPlainObject(sourceObject) ? Object : undefined) {
		case Object:
			if (typeDef) {
				TrackedObject = typeDef.TrackedObject;
				if (!TrackedObject) {
					typeDef.TrackedObject = TrackedObject = class extends GenericTrackedObject {};
					assignTrackedAccessors(TrackedObject, typeDef);
				}
				return new TrackedObject(sourceObject, writableOwner);
			} else {
				return new GenericTrackedObject(sourceObject, writableOwner);
			}
		case Array:
			const trackedArray = new TrackedArray(sourceObject.length, sourceObject, writableOwner);
			for (let i = 0, l = sourceObject.length; i < l; i++) {
				let element = sourceObject[i];
				if (element && typeof element === 'object') {
					element = trackObject(element, typeDef?.elements, trackedArray);
					// an element's in-place edit must reach the patch (hasChanges compares these by value), not the record
					if (element instanceof Date) element = new Date(element.getTime());
					else if (element instanceof Uint8Array) element = Uint8Array.prototype.slice.call(element);
				}
				trackedArray[i] = element;
			}
			if (!writableOwner) return trackedArray;
			return new Proxy(trackedArray, {
				set(target, name, value) {
					if (typeof name === 'string') {
						assertWritable(target);
						target[HAS_ARRAY_CHANGES] = true;
					}
					return Reflect.set(target, name, value, target);
				},
				defineProperty(target, name, descriptor) {
					if (typeof name === 'string') {
						assertWritable(target);
						target[HAS_ARRAY_CHANGES] = true;
					}
					return Reflect.defineProperty(target, name, descriptor);
				},
				deleteProperty(target, name) {
					if (typeof name === 'string') {
						assertWritable(target);
						target[HAS_ARRAY_CHANGES] = true;
					}
					return Reflect.deleteProperty(target, name);
				},
			});
		// any other objects (like Date) are left unchanged
		default:
			return sourceObject;
	}
}
let hasDeletedKeys: (state: any) => boolean;
/**
 * A nested object of a tracked record. Its constructor returns a proxy that presents the data as own properties, so
 * that spread, `Object.keys`, `in` and `delete` act as on the plain object it stands for. A stored key shadows a method
 * of the same name, as an own property does, so code here reads the state behind the proxy with `stateOf`.
 */
export class GenericTrackedObject<T extends object = any> {
	#record: T;
	#changes: Partial<T>;
	#hasDeletedKeys = false;
	#writableOwner: any;
	#writableGeneration: any;
	#proxy: this;
	static {
		hasDeletedKeys = (state) => typeof state === 'object' && #hasDeletedKeys in state && state.#hasDeletedKeys;
	}
	static #proxyHandler: ProxyHandler<GenericTrackedObject> = {
		get(target, name, receiver) {
			if (typeof name === 'symbol') {
				if (name === TRACKED_STATE) return receiver === target.#proxy ? target : undefined;
				return Reflect.get(target, name, receiver);
			}
			const resolved = target[RESOLVED_ACCESSORS];
			if (resolved && name in resolved) return resolved[name].get.call(receiver);
			const changes = target.#changes;
			const record = target.#record;
			if (changes && name in changes) {
				const value = changes[name];
				return isOperation(value) ? resolveOperation(value, record?.[name]) : value;
			}
			const sourceValue = record?.[name];
			const type = typeof sourceValue;
			// Object.prototype holds only functions and an object, so any other value is the record's own
			if (sourceValue === null || (type !== 'object' && type !== 'function' && type !== 'undefined'))
				return sourceValue;
			if (!record || !Object.hasOwn(record, name)) return target[name];
			if (type === 'undefined') return undefined;
			const accessor = target[DECLARED_ACCESSORS][name];
			return accessor ? accessor.get.call(target) : getUndeclaredProperty(target, name);
		},
		set(target, name, value, receiver) {
			// an object that inherits from this one takes the property itself
			if (receiver !== target.#proxy)
				return Reflect.defineProperty(receiver, name, { value, writable: true, enumerable: true, configurable: true });
			if (typeof name === 'symbol') return Reflect.set(target, name, value);
			const accessor = target[DECLARED_ACCESSORS][name];
			if (accessor) accessor.set.call(target[RESOLVED_ACCESSORS]?.[name] ? receiver : target, value);
			else getChanges(target)[name] = value;
			return true;
		},
		has(target, name) {
			return typeof name === 'symbol' ? Reflect.has(target, name) : target.#holds(name) || name in ObjectPrototype;
		},
		ownKeys(target) {
			const record = target.#record;
			const changes = target.#changes;
			let names: (string | symbol)[] = record ? Object.keys(record) : [];
			for (const name in changes) {
				if (record && Object.hasOwn(record, name)) continue;
				// a key was added: let an object order them, since integer keys come first
				names = Object.keys({ ...record, ...changes });
				break;
			}
			const symbols = Object.getOwnPropertySymbols(target);
			return symbols.length > 0 ? names.concat(symbols) : names;
		},
		getOwnPropertyDescriptor(target, name) {
			if (typeof name === 'symbol') return Reflect.getOwnPropertyDescriptor(target, name);
			if (!target.#holds(name)) return undefined;
			const value = GenericTrackedObject.#proxyHandler.get(target, name, target.#proxy);
			return { value, writable: true, enumerable: true, configurable: true };
		},
		defineProperty(target, name, descriptor) {
			if (typeof name === 'symbol') return Reflect.defineProperty(target, name, descriptor);
			// refused unless it is what an assignment makes, which is all a record can hold; an omitted flag keeps a held
			// property as it is and is false for a new one
			const held = target.#holds(name);
			const { writable = held, enumerable = held, configurable = held } = descriptor;
			if (!('value' in descriptor && writable && enumerable && configurable)) return false;
			target.#proxy[name] = descriptor.value;
			return true;
		},
		deleteProperty(target, name) {
			if (typeof name === 'symbol') return Reflect.deleteProperty(target, name);
			assertWritable(target);
			if (target.#changes) delete target.#changes[name];
			if (target.#record && Object.hasOwn(target.#record, name)) {
				if (!target.#hasDeletedKeys) {
					target.#record = { ...target.#record };
					target.#hasDeletedKeys = true;
				}
				delete target.#record[name];
			}
			return true;
		},
		// a target that is not extensible may report only its own keys, and the data is not on the target
		preventExtensions: () => false,
	};
	#holds(name: string): boolean {
		const changes = this.#changes;
		const record = this.#record;
		return (Boolean(changes) && Object.hasOwn(changes, name)) || (Boolean(record) && Object.hasOwn(record, name));
	}
	constructor(sourceObject?: GenericTrackedObject<T> | T, writableOwner?: any) {
		if (isTracked(sourceObject))
			throw new Error('Can not track an already tracked object, check for circular references');
		// without an owner this is not read from a stored record, so it can hold tracked objects
		this.#record = (writableOwner ? sourceObject : plainData(sourceObject)) as any;
		this.#writableOwner = writableOwner;
		this.#writableGeneration = writableOwner?.[GET_TRACKED_WRITE_GENERATION]?.();
		hasTrackedValues = true;
		return (this.#proxy = new Proxy<any>(this, GenericTrackedObject.#proxyHandler));
	}
	[ASSERT_TRACKED_WRITABLE]() {
		this.#writableOwner?.[ASSERT_TRACKED_WRITABLE]?.(this.#writableGeneration);
	}
	[GET_TRACKED_WRITE_GENERATION]() {
		return this.#writableGeneration;
	}
	getRecord(): T {
		return stateOf(this).#record;
	}
	setRecord(record: T) {
		stateOf(this).#record = record;
	}
	getChanges() {
		return stateOf(this).#changes;
	}
	_setChanges(changes: Partial<T>) {
		stateOf(this).#changes = changes;
	}
}
assignTrackedAccessors(GenericTrackedObject, {});
function setField(record, name: string, value) {
	// assigning __proto__ would replace the prototype instead of adding the key
	if (name === '__proto__')
		Object.defineProperty(record, name, { value, writable: true, enumerable: true, configurable: true });
	else record[name] = value;
}
// after a delete, the object's record is a copy of its own that later deletes edit, so what is saved must not be it
function copyWithoutDeletedKeys(state) {
	return hasDeletedKeys(state) ? { ...state.getRecord() } : undefined;
}
/**
 * Collapse the changed and transitive and source/record data into single object that
 * can be directly serialized. Performed recursively
 * @param target
 * @returns
 */
export function collapseData(target) {
	target = stateOf(target);
	if (target.constructor === Array) return collapseArray(target);
	const changes = pendingChanges(target);
	let copiedSource = copyWithoutDeletedKeys(target);
	for (const key in changes) {
		// copy the source first so we have properties in the right order and can override them
		if (!copiedSource) copiedSource = isTracked(target) ? { ...target.getRecord() } : {};
		let value = changes[key];
		if (value && typeof value === 'object') {
			if (isOperation(value)) value = resolveOperation(value, copiedSource[key]);
			else value = detachedData(value);
		}
		setField(copiedSource, key, value);
	}
	const keys = Object.keys(target); // we use Object.keys because it is expected that the many inherited enumerables would slow a for-in loop down
	if (isTracked(target)) {
		for (const key of keys) {
			if (!hasOwnChange(target, key)) continue;
			if (!copiedSource) copiedSource = { ...target.getRecord() };
			const value = target[key];
			copiedSource[key] = plainData(value);
		}
	} else if (keys.length > 0) {
		if (!copiedSource) copiedSource = {};
		Object.assign(copiedSource, target);
	}
	return copiedSource || (isTracked(target) ? target.getRecord() : undefined) || target;
}
function collapseArray(target: any) {
	if (isTracked(target) && !hasChanges(target)) return target.getRecord();
	return materializeArray(target);
}
function materializeArray(target) {
	const collapsed = new Array(target.length);
	for (let i = 0, l = target.length; i < l; i++) {
		collapsed[i] = plainData(target[i]);
	}
	return collapsed;
}
// until this thread tracks a value nothing can hold one, so writes that never use one are not walked
let hasTrackedValues = false;
const TOO_DEEP = Symbol('too-deep');
const MAX_UNCHECKED_DEPTH = 100;
function plainData(value) {
	if (!hasTrackedValues) return value;
	try {
		return withoutTracked(value, 0);
	} catch (error) {
		if (error !== TOO_DEEP) throw error;
		return withoutTracked(value, 0, new Map()); // it may be cyclic, as a class field can be
	}
}
function withoutTracked(value, depth: number, visited?: Map<object, any>) {
	if (value === null || typeof value !== 'object') return value;
	const prototype = Object.getPrototypeOf(value);
	let isArray = prototype === Array.prototype;
	if (!isArray && prototype !== ObjectPrototype) {
		if (isTracked(value)) {
			const data = collapseData(value);
			return depth === 0 ? data : editableCopy(data);
		}
		isArray = Array.isArray(value);
		if (!isArray && !isPlainObject(value)) return value;
	}
	let copy;
	if (visited) {
		if (visited.has(value)) return visited.get(value);
		visited.set(value, (copy = isArray ? value.slice() : { ...value }));
	} else if (depth === MAX_UNCHECKED_DEPTH) throw TOO_DEEP;
	if (isArray) {
		for (let i = 0, l = value.length; i < l; i++) {
			const element = value[i];
			if (element === null || typeof element !== 'object') continue;
			const data = withoutTracked(element, depth + 1, visited);
			if (data !== element) (copy ??= value.slice())[i] = data;
		}
	} else {
		for (const key in value) {
			const child = value[key];
			if (child === null || typeof child !== 'object') continue;
			const data = withoutTracked(child, depth + 1, visited);
			if (data !== child) (copy ??= { ...value })[key] = data;
		}
	}
	return copy ?? value;
}
// stored data that a plain object brings into a write: it is frozen or shared, and validation converts values in place
function editableCopy(value) {
	if (value === null || typeof value !== 'object') return value;
	if (Array.isArray(value)) return value.map(editableCopy);
	if (!isPlainObject(value)) return value;
	const copy = { ...value };
	for (const key in copy) {
		const child = copy[key];
		if (child !== null && typeof child === 'object') copy[key] = editableCopy(child);
	}
	return copy;
}
// copies a plain object or array itself too, so a later edit of the assigned one is not in what is saved
function detachedData(value) {
	const data = plainData(value);
	if (data !== value) return data;
	return Array.isArray(value) ? value.slice() : isPlainObject(value) ? { ...value } : value;
}
/** What a write is given as its record, patch or message, as plain data. A table instance is returned as it is. */
export function plainPayload(payload) {
	if (!hasTrackedValues || payload === null || typeof payload !== 'object') return payload;
	const root = plainRoot(payload);
	if (root !== payload || (isTracked(payload) && !Array.isArray(payload))) return root;
	const data = plainData(payload);
	if (data !== payload || Array.isArray(payload) || ArrayBuffer.isView(payload) || isPlainObject(payload)) return data;
	// an instance of another class, stored as its fields unless it says what it is stored as
	if (typeof payload.toJSON === 'function') return payload;
	let copy;
	for (const key of Object.keys(payload)) {
		const value = payload[key];
		const field = isTracked(value) ? editableCopy(collapseData(value)) : plainData(value);
		if (field === value) continue;
		copy ??= Object.setPrototypeOf({ ...payload }, Object.getPrototypeOf(payload));
		copy[key] = field;
	}
	return copy ?? payload;
}
export function plainRoot(payload) {
	return payload?.[TRACKED_STATE] ? editableCopy(collapseData(payload)) : payload;
}
const hasOwnProperty = Object.prototype.hasOwnProperty;
// a data member named getRecord (JSON can carry one) does not make a value a tracked wrapper
function isTracked(value) {
	return value?.[TRACKED_STATE] !== undefined || typeof value?.getRecord === 'function';
}
function pendingChanges(target) {
	return isTracked(target) ? stateOf(target).getChanges?.() : undefined;
}
/** Whether a write sets a field of a nested value, rather than carrying it in a stored object */
export function assignsField(value, name: string): boolean {
	const assigned = value[TRACKED_STATE] ? pendingChanges(value) : value;
	return Boolean(assigned) && Object.hasOwn(assigned, name);
}
/**
 * Collapse the changed data and source/record data into single object
 * that is frozen and suitable for storage and caching
 * @param target
 * @returns
 */
export function updateAndFreeze(target, changes = pendingChanges(target), mergeOwnProperties = true) {
	let mergedUpdatedObject: any;
	if (!target) return changes;
	if (isTracked(target) && target.constructor === Array && !Object.isFrozen(target)) {
		if (!hasChanges(target)) return (target as any).getRecord();
		// Materialize a plain array so the stored value retains neither the mutation proxy nor its owner.
		mergedUpdatedObject = new Array(target.length);
		for (let i = 0, l = target.length; i < l; i++) {
			let value = target[i];
			if (value && typeof value === 'object') {
				value = isTracked(value) ? updateAndFreeze(value) : plainData(value);
			}
			mergedUpdatedObject[i] = value;
		}
		return Object.freeze(mergedUpdatedObject);
	}
	target = stateOf(target);
	const mergesOwnChanges = isTracked(target) && changes === pendingChanges(target);
	mergedUpdatedObject = copyWithoutDeletedKeys(target);
	// copy the changes into the merged updated object
	for (const key in changes) {
		// copy the source first so we have properties in the right order and can override them
		if (!mergedUpdatedObject) mergedUpdatedObject = { ...(isTracked(target) ? target.getRecord() : target) };
		let value = changes[key];
		if (value && typeof value === 'object') {
			if (isOperation(value)) {
				// Resolve against the explicit operation registry, not the crdt.ts export namespace,
				// so a crafted/corrupt `__op__` naming another export can't be invoked as an operation.
				const operation = crdtOperations.operations[value.__op__];
				if (operation) operation(mergedUpdatedObject, key, value);
				else {
					// An unrecognized CRDT operation — corruption, or an op type from a newer node this
					// version can't apply. This runs on the write/replication apply path, where throwing
					// would abort the commit and can wedge a subscription, so skip the op instead: the
					// field keeps its base value and a full-copy re-converges the record. Read-path
					// reconstruction (crdt.applyForward/applyReverse) still throws loudly by design.
					harperLogger.warn(`Skipping unrecognized CRDT operation "${value.__op__}" on property "${key}"`);
				}
				continue;
			} else if (isTracked(value)) value = updateAndFreeze(value);
			else if (mergesOwnChanges) value = plainData(value);
		}
		mergedUpdatedObject[key] = value;
	}
	// now copy any properties on the instances itself to the merged updated object
	if (mergeOwnProperties && !Array.isArray(target) && isTracked(target)) {
		for (const key of Object.keys(target)) {
			if (!hasOwnChange(target, key)) continue;
			if (!mergedUpdatedObject) mergedUpdatedObject = { ...target.getRecord() };
			mergedUpdatedObject[key] = committedOwnValue(target[key]);
		}
	}
	return mergedUpdatedObject ? Object.freeze(mergedUpdatedObject) : isTracked(target) ? target.getRecord() : target;
}
/**
 * Determine if any changes have been made to this tracked object
 * @param target
 * @returns
 */
export function hasChanges(target) {
	target = stateOf(target);
	const source = target.getRecord?.();
	if (source === undefined) return true; // if no original source then it is always a change
	if (hasDeletedKeys(target)) return true;
	if (target.constructor === Array) {
		if (!source) return true;
		if (target[HAS_ARRAY_CHANGES]) return true;
		if (target.length !== source.length) return true;
		for (let i = 0, l = target.length; i < l; i++) {
			const sourceValue = source[i];
			const targetValue = target[i];
			if (sameValue(targetValue, sourceValue) || sameCopy(targetValue, sourceValue)) continue;
			if (sourceValue && isTracked(targetValue) && stateOf(targetValue).getRecord() === sourceValue) {
				if (hasChanges(targetValue)) return true;
			} else return true;
		}
	} else {
		const changes = target.getChanges?.();
		if (changes && !source) return true;
		for (const key in changes) {
			if (hasOwnChange(target, key)) continue;
			const value = changes[key];
			if (value && typeof value === 'object') {
				const sourceValue = source[key];
				// could just be a copy, need to check
				if (sourceValue && isTracked(value) && stateOf(value).getRecord() === sourceValue) {
					if (hasChanges(value)) return true;
				} else return true;
			} else return true;
		}
		for (const key of Object.keys(target)) {
			const value = target[key];
			if (!sameOwnValue(value, source?.[key]) && !atOwnBaseline(target, key, value)) return true;
		}
	}
	return false;
}
const ownBaselines = new WeakMap<object, any>();
const SNAPSHOT = Symbol('snapshot');
const IDENTITY = Symbol('identity');
/**
 * Record the own properties a framework-constructed instance starts with (class fields such as `hits = 0`
 * on a Table subclass), so they enter a patch only once changed. An object `structuredClone` reproduces (plain
 * data, a Date) can change in place, so it is kept as a deep copy and compared by content; any other value
 * (a helper instance, a Buffer, a function) is compared by identity.
 */
export function recordOwnBaseline(instance: any) {
	let baseline;
	for (const key of Object.keys(instance)) {
		(baseline ??= Object.create(null))[key] = baselineEntry(instance[key]);
	}
	if (baseline) ownBaselines.set(instance, baseline);
}
function baselineEntry(value) {
	if (typeof value === 'function') return { [IDENTITY]: value };
	if (value !== null && typeof value === 'object') {
		const copy = contentCopy(value);
		return copy === undefined ? { [IDENTITY]: value } : { [SNAPSHOT]: copy };
	}
	return value;
}
function atOwnBaseline(target, key: string, value) {
	const baseline = ownBaselines.get(target);
	if (baseline === undefined || !(key in baseline)) return false;
	const initial = baseline[key];
	if (initial?.[SNAPSHOT]) return sameContent(value, initial[SNAPSHOT]);
	if (initial?.[IDENTITY]) return value === initial[IDENTITY];
	return sameValue(value, initial);
}
/**
 * After a commit (or a save with nothing to write), a changed own property is compared with the value the record now
 * holds, which the patch wrote or already had, so it is a change again only once edited; an own property still at its
 * baseline (an untouched class field) keeps it
 */
export function releaseOwnBaseline(target, patch, ownKeys = Object.keys(target)) {
	let baseline = ownBaselines.get(target);
	for (const key of ownKeys) {
		if (!hasOwnChange(target, key)) continue;
		if (baseline === undefined) ownBaselines.set(target, (baseline = Object.create(null)));
		baseline[key] = baselineEntry(patch && key in patch ? patch[key] : target[key]);
	}
}
function committedOwnValue(value) {
	return isTracked(value) ? collapseData(value) : plainCopy(plainData(value));
}
function removeOwnProperty(target, name: string) {
	if (!hasOwnProperty.call(target, name)) return;
	delete target[name];
	const baseline = ownBaselines.get(target);
	if (baseline !== undefined) delete baseline[name];
}
/** Whether an own property of the instance is data to write, rather than an untouched class field */
export function hasOwnChange(target, key: string) {
	return hasOwnProperty.call(target, key) && !atOwnBaseline(target, key, target[key]);
}
// An own object value is not tracked: the record gets a copy of a Date, Bytes or exactly copyable plain data,
// so a later in-place edit of the instance's object is a difference in content rather than invisible.
// Anything else (a Map, data holding a Blob) is stored as it is.
function plainCopy(value) {
	if (value === null || typeof value !== 'object') return value;
	if (value instanceof Date) return new Date(value.getTime());
	if (value instanceof Uint8Array) return Uint8Array.prototype.slice.call(value);
	if (!isPlainData(value)) return value;
	return contentCopy(value) ?? value;
}
// by prototype, since `constructor` can be a data member
function isPlainData(value) {
	const prototype = Object.getPrototypeOf(value);
	return prototype === Object.prototype || prototype === Array.prototype || prototype === null;
}
// of any realm, since a component can run in a VM context with an Object of its own
function isPlainObject(value) {
	const prototype = Object.getPrototypeOf(value);
	return (
		prototype === ObjectPrototype ||
		prototype === null ||
		(Object.getPrototypeOf(prototype) === null && Object.hasOwn(prototype, 'hasOwnProperty'))
	);
}
function contentCopy(value) {
	let copy;
	try {
		copy = structuredClone(value);
	} catch {
		return;
	}
	if (Object.getPrototypeOf(value) === null) Object.setPrototypeOf(copy, null);
	return isDeepStrictEqual(copy, value) ? copy : undefined;
}
function sameOwnValue(value, recordValue) {
	if (sameValue(value, recordValue) || sameCopy(value, recordValue)) return true;
	return value !== null && typeof value === 'object' && isPlainData(value) && sameContent(value, recordValue);
}
function sameContent(value, data) {
	if (data === null || typeof data !== 'object') return false;
	if (isDeepStrictEqual(value, data)) return true;
	const plain = plainData(value);
	return plain !== value && isDeepStrictEqual(plain, data);
}
function sameValue(a, b) {
	return a === b || (a !== a && b !== b); // NaN
}
function sameCopy(copy, source) {
	if (copy instanceof Date) return source instanceof Date && sameValue(copy.getTime(), source.getTime());
	if (copy instanceof Uint8Array) return source instanceof Uint8Array && Buffer.compare(copy, source) === 0;
	return false;
}

/**
 * The incremental update a tracked instance commits (see resources/DESIGN.md). Returns undefined when
 * nothing changed on an existing record, and `changes` itself when it needs no normalization; never
 * mutates `changes`, which is the instance's live tracked state or the caller's update object.
 */
export function collapseChanges(target, changes, includeOwnProperties: boolean | string[] = true) {
	// a non-object root (null, a primitive, an array, binary data) is not a patch; leave it for the write's root validation
	if (
		changes !== undefined &&
		(changes === null ||
			typeof changes !== 'object' ||
			Array.isArray(changes) ||
			ArrayBuffer.isView(changes) ||
			changes instanceof ArrayBuffer)
	)
		return changes;
	const source = target.getRecord?.();
	const ownKeys = Array.isArray(includeOwnProperties)
		? includeOwnProperties
		: includeOwnProperties
			? Object.keys(target)
			: [];
	let patch = changes;
	let keyCount = 0;
	for (const key in changes) {
		const value = changes[key];
		let committed = value;
		if (ownKeys.length > 0 && hasOwnChange(target, key)) committed = OMITTED;
		else if (isTracked(value)) {
			const state = stateOf(value);
			if (source && state.getRecord() === source[key] && !hasChanges(state)) committed = OMITTED;
			else committed = state.constructor === Array ? materializeArray(state) : collapseData(state);
		} else committed = plainData(value);
		if (committed !== value && patch === changes) {
			patch = Object.create(null);
			for (const priorKey in changes) {
				if (priorKey === key) break;
				patch[priorKey] = changes[priorKey];
			}
		}
		if (committed === OMITTED) continue;
		if (patch !== changes) patch[key] = committed;
		keyCount++;
	}
	for (const key of ownKeys) {
		const value = target[key];
		if (sameOwnValue(value, source?.[key]) || atOwnBaseline(target, key, value)) continue;
		if (patch === changes) patch = Object.assign(Object.create(null), changes);
		patch[key] = committedOwnValue(value);
		keyCount++;
	}
	// with no record to compare against, any update (even an empty one) writes, as hasChanges decides
	if (keyCount === 0) return source ? undefined : patch;
	return patch;
}
const OMITTED = {};

export function applyOwnChanges(target, patch, ownKeys = Object.keys(target)) {
	for (const name of ownKeys) {
		if (
			hasOwnChange(target, name) &&
			Object.hasOwn(patch, name) &&
			!sameOwnValue(target[name], patch[name]) &&
			!Reflect.set(target, name, plainCopy(patch[name]))
		) {
			throw new ClientError(`Property ${name} is read-only, so its value cannot be converted`);
		}
	}
}

/**
 * Add a numeric delta to a property of a tracked object, composing with whatever this transaction
 * already set for it: a pending addition folds into a single addition, an assigned value becomes the
 * sum.
 */
export function addToChanges(target, property: string, value: number | bigint, fullUpdate = false) {
	if (typeof value === 'bigint') value = target[EXACT_NUMBER_DELTA](property, value);
	// a full update stores its changes, not own properties, so an own value moves into them
	if (fullUpdate) return target.set(property, crdtOperations.addValues(target.getProperty(property), value));
	if (hasOwnChange(target, property)) {
		target[property] = crdtOperations.addValues(target[property], value);
		return;
	}
	const changes = target.getChanges();
	if (changes && Object.hasOwn(changes, property)) {
		const prior = changes[property];
		// a tracked wrapper that was only read is not a prior value
		if (isTracked(prior) && stateOf(prior).getRecord() === target.getRecord?.()?.[property] && !hasChanges(prior))
			target.set(property, new Addition(value));
		else if (prior?.__op__ === 'add') target.set(property, new Addition(addDeltas(prior.value, value)));
		else target.set(property, crdtOperations.addValues(prior, value));
	} else target.set(property, new Addition(value));
}

function isUpdateObject(value: any): boolean {
	return (
		value !== null &&
		typeof value === 'object' &&
		!Array.isArray(value) &&
		!ArrayBuffer.isView(value) &&
		!(value instanceof ArrayBuffer)
	);
}

export function mergeUpdateChanges(previous, changes, validateField, fullUpdate = false) {
	if (changes === undefined) return previous;
	if (!isUpdateObject(previous) || !isUpdateObject(changes)) return changes;
	const merged = { ...previous, ...changes };
	for (const name of Object.keys(changes)) {
		const value = changes[name];
		if (!value?.__op__ || (!fullUpdate && !Object.hasOwn(previous, name))) continue;
		const next = validateField(name, value, false);
		if (!next || value.__op__ !== 'add') continue;
		const previousValue = previous[name];
		// An add establishes a missing value; only its result must satisfy a required field.
		const first = previousValue == null ? { [name]: previousValue } : validateField(name, previousValue, true);
		if (!first) {
			merged[name] = previous[name];
			continue;
		}
		const prior = first[name];
		const delta = next[name].value;
		if (!fullUpdate && prior?.__op__ === 'add') merged[name] = new Addition(addDeltas(prior.value, delta));
		else if (fullUpdate || !prior?.__op__) merged[name] = crdtOperations.addValues(prior, delta);
	}
	return merged;
}

function addDeltas(first, second) {
	const firstType = typeof first;
	const secondType = typeof second;
	if ((firstType !== 'number' && firstType !== 'bigint') || (secondType !== 'number' && secondType !== 'bigint'))
		return crdtOperations.addValues(first, second);
	if (firstType !== secondType) {
		if ((firstType === 'bigint' || Number.isInteger(first)) && (secondType === 'bigint' || Number.isInteger(second)))
			return BigInt(first) + BigInt(second);
		return Number(first) + Number(second);
	}
	const sum = first + second;
	return typeof sum === 'number' && !Number.isFinite(sum) && Number.isInteger(first) && Number.isInteger(second)
		? BigInt(first) + BigInt(second)
		: sum;
}

const HAS_ARRAY_CHANGES = Symbol.for('has-array-changes');
const TRACKED_ARRAY_RECORD = Symbol('tracked-array-record');
const TRACKED_WRITABLE_OWNER = Symbol('tracked-writable-owner');
const TRACKED_WRITABLE_GENERATION = Symbol('tracked-writable-generation');
class TrackedArray extends Array {
	[TRACKED_ARRAY_RECORD]: any;
	[TRACKED_WRITABLE_OWNER]: any;
	[TRACKED_WRITABLE_GENERATION]: any;
	[HAS_ARRAY_CHANGES]: boolean;
	constructor(length, record, writableOwner) {
		super(length);
		this[TRACKED_ARRAY_RECORD] = record;
		this[TRACKED_WRITABLE_OWNER] = writableOwner;
		this[TRACKED_WRITABLE_GENERATION] = writableOwner?.[GET_TRACKED_WRITE_GENERATION]?.();
		hasTrackedValues = true;
	}
	[ASSERT_TRACKED_WRITABLE]() {
		this[TRACKED_WRITABLE_OWNER]?.[ASSERT_TRACKED_WRITABLE]?.(this[TRACKED_WRITABLE_GENERATION]);
	}
	[GET_TRACKED_WRITE_GENERATION]() {
		return this[TRACKED_WRITABLE_GENERATION];
	}
	getRecord() {
		return this[TRACKED_ARRAY_RECORD];
	}
	splice(...args) {
		this[HAS_ARRAY_CHANGES] = true;
		return (super.splice as any)(...args);
	}
	push(...args) {
		this[HAS_ARRAY_CHANGES] = true;
		return (super.push as any)(...args);
	}
	pop() {
		this[HAS_ARRAY_CHANGES] = true;
		return super.pop();
	}
	unshift(...args) {
		this[HAS_ARRAY_CHANGES] = true;
		return (super.unshift as any)(...args);
	}
	shift() {
		this[HAS_ARRAY_CHANGES] = true;
		return super.shift();
	}
}
TrackedArray.prototype.constructor = Array; // this makes type checks easier/faster (and we want it to be Array like too)

// Copy a record into a resource, using copy-on-write for nested objects/arrays
export function copyRecord(record, targetResource, attributes = Object.keys(record)) {
	targetResource.setRecord(record);
	for (const attribute of attributes) {
		// do not override existing methods
		if (targetResource[attribute] === undefined) {
			const value = record[attribute];
			// use copy-on-write for sub-objects
			if (typeof value === 'object' && value) setSubObject(targetResource, attribute, value);
			// primitives can be directly copied
			else targetResource[attribute] = value;
		}
	}
}
export const NOT_COPIED_YET = {};
let copyEnabled = true;
function setSubObject(targetResource, key, storedValue) {
	let value = NOT_COPIED_YET;
	Object.defineProperty(targetResource, key, {
		get() {
			if (value === NOT_COPIED_YET && copyEnabled) {
				switch (storedValue.constructor) {
					case Object:
						copyRecord(storedValue, (value = new UpdatableObject()));
						break;
					case Array:
						copyArray(storedValue, (value = new UpdatableArray()));
						break;
					default:
						value = storedValue;
				}
			}
			return value;
		},
		set(newValue) {
			value = newValue;
		},
		enumerable: true,
		configurable: true,
	});
}
export function withoutCopying(callback) {
	copyEnabled = false;
	const result = callback();
	copyEnabled = true;
	return result;
}
class UpdatableObject {
	// eventually provide CRDT functions here like add, subtract
}
class UpdatableArray extends Array {
	// eventually provide CRDT tracking for push, unshift, pop, etc.
}
function copyArray(storedArray, targetArray) {
	for (let i = 0, l = storedArray.length; i < l; i++) {
		let value = storedArray[i];
		// copy sub-objects (it assumed we don't really need to lazily access entries in an array,
		// if an array is accessed, probably all elements in array will be accessed
		if (typeof value === 'object' && value) {
			if (value.constructor === Object) copyRecord(value, (value = new UpdatableObject()));
			else if (value.constructor === Array) copyArray(value, (value = new UpdatableArray()));
		}
		targetArray[i] = value;
	}
}
export class Addition {
	__op__ = 'add';
	value: any;
	constructor(value) {
		this.value = value;
	}
	update(previousValue) {
		// Shared with crdt.add so the read path folds identically to the storage path.
		return crdtOperations.addValues(previousValue, this.value);
	}
}
