import { ServerError } from '../utility/errors/hdbError.ts';
import type { UserRoleDatabasePermissions } from '../security/user.ts';
import type { Conditions, Context, DirectCondition, Id, Select, Sort } from './ResourceInterface.ts';
import { parseQuery } from './search.ts';

export const CLONE_QUERY = Symbol.for('harper.cloneQuery');

const clonedQueries = new WeakSet<object>();
const queryCallbacks = new Set<string | symbol>([
	Symbol.iterator,
	'rowFilter',
	'vectorFilter',
	'eventFilter',
	'listener',
]);

function requireCloneHook(name: string | symbol): never {
	throw new ServerError(`Query helper ${String(name)} requires a [CLONE_QUERY]() factory`);
}

export const AUTHORIZATION_SELECT = Symbol.for('harper.authorizationSelect');

export let markDispatchTarget: (target: RequestTarget) => RequestTarget;
let isDispatchTarget: (target: any) => boolean;
let copyRequestTarget: (source: RequestTarget) => RequestTarget;
let copyRequestTargetPath: (source: RequestTarget, copy: RequestTarget) => void;

// Reusing a caller-owned query must not lose predicates when its iterator has already been consumed.
const iteratorSnapshots = new WeakMap<object, { values?: any[]; error?: unknown }>();

function replayIterator(source: any, iteratorMethod?: () => Iterator<any>): Iterator<any> {
	const iterator = (iteratorMethod ?? source[Symbol.iterator]).call(source);
	let snapshot = iteratorSnapshots.get(iterator);
	if (!snapshot) {
		snapshot = {};
		iteratorSnapshots.set(iterator, snapshot);
		try {
			snapshot.values = Array.from({ [Symbol.iterator]: () => iterator });
		} catch (error) {
			snapshot.error = error;
		}
	}
	if (Object.hasOwn(snapshot, 'error')) throw snapshot.error;
	if (!snapshot.values) throw new TypeError('Cannot reuse a query iterator while it is running');
	return snapshot.values[Symbol.iterator]();
}

export function setLoadedFromSource(target: any, loadedFromSource: boolean): void {
	if (target && typeof target === 'object') Reflect.set(target, 'loadedFromSource', loadedFromSource);
}

export function copyQueryConditions(value: any): any {
	return value && !Array.isArray(value) && typeof value[Symbol.iterator] === 'function'
		? { [Symbol.iterator]: () => replayIterator(value) }
		: value;
}

function isObjectPrototype(object: any): boolean {
	if (Object.getPrototypeOf(object) !== null) return false;
	const constructor = Object.getOwnPropertyDescriptor(object, 'constructor')?.value;
	return (
		typeof constructor === 'function' &&
		Function.prototype.toString.call(constructor) === Function.prototype.toString.call(Object)
	);
}

function copyQueryFields(source: any, stop = Object.prototype, skipArrayIndices = false): PropertyDescriptorMap {
	const descriptors: PropertyDescriptorMap = Object.create(null);
	const seen = new Set<string | symbol>();
	for (let object = source; object && object !== stop; object = Object.getPrototypeOf(object)) {
		if (object !== source && isObjectPrototype(object)) break;
		for (const name of Reflect.ownKeys(object)) {
			if (
				skipArrayIndices &&
				typeof name === 'string' &&
				(name === 'length' || (name !== '4294967295' && String(Number(name) >>> 0) === name))
			)
				continue;
			if (seen.has(name)) continue;
			seen.add(name);
			const descriptor = Object.getOwnPropertyDescriptor(object, name);
			if (!descriptor) continue;
			if ('value' in descriptor) {
				if (
					typeof descriptor.value === 'function' &&
					(name !== 'constructor' || object === source) &&
					!queryCallbacks.has(name)
				)
					requireCloneHook(name);
				if (name === Symbol.iterator && typeof descriptor.value === 'function') {
					descriptors[name] = {
						value: () => replayIterator(source),
						writable: true,
						enumerable: descriptor.enumerable,
						configurable: true,
					};
					continue;
				}
				if (object !== source && typeof descriptor.value === 'function') continue;
				descriptors[name] = { ...descriptor, writable: true, configurable: true };
			} else {
				const materialize = (receiver: any, value: any) => {
					if (typeof value === 'function' && !queryCallbacks.has(name)) requireCloneHook(name);
					if (name === Symbol.iterator && typeof value === 'function') {
						const iteratorMethod = value;
						value = () => replayIterator(source, iteratorMethod);
					} else if (name === 'conditions') value = copyQueryConditions(value);
					Object.defineProperty(receiver, name, {
						value,
						writable: true,
						enumerable: descriptor.enumerable,
						configurable: true,
					});
					return value;
				};
				descriptors[name] = {
					get() {
						return materialize(this, Reflect.get(source, name, source));
					},
					set(value) {
						materialize(this, value);
					},
					enumerable: descriptor.enumerable,
					configurable: true,
				};
			}
		}
	}
	return descriptors;
}

export class RequestTarget extends URLSearchParams {
	declare [CLONE_QUERY]?: () => this;
	#target?: string;
	#dispatchOwned?: boolean;
	static {
		markDispatchTarget = (target) => {
			target.#dispatchOwned = true;
			return target;
		};
		isDispatchTarget = (target) => #dispatchOwned in target && target.#dispatchOwned === true;
		copyRequestTargetPath = (source, copy) => {
			copy.#target = source.#target;
		};
		copyRequestTarget = (source) => {
			const copy = new RequestTarget();
			for (const [name, value] of URLSearchParams.prototype.entries.call(source))
				URLSearchParams.prototype.append.call(copy, name, value);
			copy.#target = source.#target;
			copy.#dispatchOwned = true;
			const prototype = Object.getPrototypeOf(source);
			Object.defineProperties(copy, copyQueryFields(source, RequestTarget.prototype));
			Object.setPrototypeOf(copy, prototype);
			return copy;
		};
	}
	pathname: string;
	search?: string;
	/** Target a specific record, but can be combined with select */
	id?: Id;

	/** Request a specific property from the identified record */
	declare property?: string;

	/** Request best effort and returning synchronously */
	declare syncAllowed?: boolean;

	declare sync?: boolean;

	/** Indicates that this is a request to query for collection of records */
	isCollection?: boolean;
	// these are query parameters
	// we `declare` these properties so we don't create them on every instance, as they are usually not present
	/**	 The conditions to use in the query, that the returned records must satisfy	 */
	declare conditions?: Conditions;
	/**	 The number of records to return	 */
	declare limit?: number;
	/**	 The number of records to skip	 */
	declare offset?: number;
	/**	 The number of operator to use*/
	declare operator?: 'AND' | 'OR';
	/**	 The sort attribute and direction to use */
	/** @ts-expect-error USP has a sort method, we hide it */
	sort?: Sort = null;
	/**	 The selected attributes to return	 */
	declare select?: Select;
	/**	 Return an explanation of the query order */
	declare explain?: boolean;
	/** Request a total count of matching records for pagination (REST `Prefer: count=exact|estimated`). */
	declare count?: 'exact' | 'estimated';
	/**	 Force the query to be executed in the order of conditions */
	declare enforceExecutionOrder?: boolean;
	declare lazy?: boolean;
	declare parseError?: Error;

	// caching directives
	declare noCacheStore?: boolean;
	declare noCache?: boolean;
	declare onlyIfCached?: boolean;
	declare staleIfError?: boolean;
	declare mustRevalidate?: boolean;

	// replication directives
	declare replicateTo?: string[];
	declare replicateFrom?: boolean;
	declare replicatedConfirmation?: number;
	declare originatingOperation?: string;
	declare previousResidency?: string[];

	// Action tracking
	/** Cache disposition of this get on a caching table: true if loaded from the source, false if
	 * served from cache. Set per-get; read it on the RequestTarget you passed to the get. */
	declare loadedFromSource?: boolean;
	declare createdNewId?: string;

	declare checkPermission?: UserRoleDatabasePermissions | boolean;
	declare subscribe?: boolean;

	declare allowFullScan?: boolean;
	declare allowConditionsOnDynamicAttributes?: boolean;

	/**
	 * Predicate-aware vector search (#1241). A `(record) => boolean` filter evaluated during HNSW
	 * traversal (and as a post-filter for other paths), so a vector sort keeps exploring until it has
	 * enough MATCHING nearest neighbors instead of post-filtering an under-filled candidate set. The
	 * function must be synchronous and side-effect free; the record it receives is frozen. JS-API only —
	 * never parsed from a REST query string (no eval of user-supplied code over HTTP).
	 */
	declare vectorFilter?: (record: any) => boolean;

	/**
	 * Application-supplied row predicate applied during query execution and against the final
	 * materialized record. JavaScript API only; never parsed from REST input. The predicate must be
	 * synchronous and side-effect free. Prefer adding indexed conditions when possible.
	 */
	declare rowFilter?: (record: any, context: Context) => boolean;

	/**
	 * When `false`, the query reads against the latest committed data without holding a consistent
	 * read snapshot open for the duration of the iteration. This trades read consistency (rows
	 * written after the scan starts may be observed) for not pinning a snapshot that blocks
	 * compaction and ties up resources — useful for long-running scans such as analytics queries.
	 * Defaults to `true` (a stable snapshot is held). Currently only honored by RocksDB-backed
	 * tables; see `DatabaseTransaction.getReadTxn`.
	 */
	declare snapshot?: boolean;

	constructor(target?: string) {
		let searchIndex: number | undefined;
		let path: string | undefined;
		if (target && (searchIndex = target.indexOf('?')) > -1) {
			// we have query parameters that need to be parsed
			path = (target as string).slice(0, searchIndex);
			const search = (target as string).slice((searchIndex as number) + 1);
			super(search);
			this.search = search;
			parseQuery(search, this);
			if (!path) {
				// if there is a query string, but no path, treat as a collection anyway
				this.isCollection = true;
				this.id = null;
				return;
			}
		} else {
			super();
			path = target;
		}
		this.pathname = path;
		this.#target = target;
		if (path) {
			// parse for properties and set the id
			if (path.startsWith('/')) path = path.substring(1);
		} else if (target === undefined) {
			return; // constructed with no target at all (internal use) — leave id/isCollection unset
		}
		if (path) {
			if (path.endsWith('/')) {
				this.isCollection = true;
			}
			this.id = path.includes('%') ? decodeURIComponent(path) : path;
		} else if (this.pathname === '/') {
			// a bare trailing slash is the documented way to address a resource's collection
			this.isCollection = true;
			this.id = null;
		} else {
			// an exact resource-path match with nothing left to parse and no trailing slash
			// (e.g. `/redirects` instead of the required `/redirects/`, harper#678): this is
			// neither a valid collection request nor a specific record, so id/isCollection must
			// still be well-defined (never left `undefined`) for dispatch to reject it cleanly
			// instead of letting downstream code assume one of them is always set.
			this.isCollection = false;
			this.id = null;
		}
	}
	toString() {
		if (this.#target) return this.#target;
		const path = this.pathname ?? this.id?.toString() ?? '';
		if (this.size > 0) return path + '?' + super.toString();
		else return path;
	}
	get url() {
		// for back-compat?
		return this.toString();
	}

	delete(name: string) {
		super.delete(name);
		if (this.conditions) {
			// remove any associated conditions (we may want to consider recursively going into nested conditions?)
			this.conditions = this.conditions.filter((condition: DirectCondition) => condition.attribute !== name);
		}
		this.#target = undefined; // remove this so that we can regenerate string representation based on query params
	}
	set(name: string, value: string) {
		this.delete(name); // clear out any existing conditions and #target
		super.set(name, value);
		this.conditions?.push({ attribute: name, value });
	}
	append(name: string, value: string) {
		super.append(name, value);
		this.#target = undefined; // remove this so that we can regenerate string representation based on query params
		this.conditions?.push({ attribute: name, value });
	}
}
export type RequestTargetOrId = RequestTarget | Id;

export function copyQueryTarget<T>(source: T): T {
	const copy = copyQueryTargetShell(source);
	const conditions = Object.getOwnPropertyDescriptor(copy, 'conditions');
	if (conditions && 'value' in conditions) (copy as any).conditions = copyQueryConditions(conditions.value);
	return copy;
}

function copyQueryTargetShell<T>(source: T): T {
	const factory = (source as any)[CLONE_QUERY];
	if (factory !== undefined) return cloneQueryInstance(source, factory);
	if (source instanceof RequestTarget) return copyRequestTarget(source) as T;
	const prototype = Object.getPrototypeOf(source);
	if (source instanceof URLSearchParams) {
		const copy = new URLSearchParams(URLSearchParams.prototype.entries.call(source));
		Object.defineProperties(copy, copyQueryFields(source, URLSearchParams.prototype));
		return Object.setPrototypeOf(copy, prototype);
	}
	if (Array.isArray(source)) {
		if (prototype === Array.prototype && !Object.hasOwn(source, 'constructor'))
			return Object.defineProperties(
				Array.prototype.slice.call(source),
				copyQueryFields(source, Array.prototype, true)
			);
		const descriptors = copyQueryFields(source, Array.prototype);
		descriptors.length.configurable = false;
		return Object.setPrototypeOf(Object.defineProperties([], descriptors), prototype);
	}
	return Object.create(prototype, copyQueryFields(source));
}

function cloneQueryInstance<T>(source: T, factory: any): T {
	if (typeof factory !== 'function') throw new ServerError('CLONE_QUERY must be a synchronous factory');
	let copy: any;
	try {
		copy = factory.call(source);
	} catch {
		throw new ServerError('CLONE_QUERY failed to construct a query');
	}
	if (copy && typeof copy.then === 'function') {
		Promise.resolve(copy).catch(() => {});
		throw new ServerError('CLONE_QUERY must return a query synchronously');
	}
	if (
		!copy ||
		typeof copy !== 'object' ||
		copy === source ||
		clonedQueries.has(copy) ||
		Object.getPrototypeOf(copy) !== Object.getPrototypeOf(source) ||
		isDispatchTarget(copy)
	)
		throw new ServerError('CLONE_QUERY must return a fresh query with the same prototype');
	clonedQueries.add(copy);
	const seen = new Set<string | symbol>();
	const transfer = (name: string | symbol, value: any, enumerable = true) => {
		let descriptor: PropertyDescriptor | undefined;
		for (let object = copy; object; object = Object.getPrototypeOf(object)) {
			descriptor = Object.getOwnPropertyDescriptor(object, name);
			if (descriptor) break;
		}
		if (descriptor && !('value' in descriptor)) {
			if (descriptor.set) {
				if (!Reflect.set(copy, name, value)) throw new ServerError(`CLONE_QUERY cannot preserve ${String(name)}`);
			} else if (!Object.is(Reflect.get(copy, name), value)) {
				throw new ServerError(`CLONE_QUERY must preserve readonly query control ${String(name)}`);
			}
		} else Object.defineProperty(copy, name, { value, writable: true, enumerable, configurable: true });
	};
	for (let object: any = source; object && object !== Object.prototype; object = Object.getPrototypeOf(object)) {
		if (object !== source && isObjectPrototype(object)) break;
		if (object === RequestTarget.prototype || object === URLSearchParams.prototype || object === Array.prototype) break;
		for (const name of Reflect.ownKeys(object)) {
			if (seen.has(name)) continue;
			seen.add(name);
			if (name === CLONE_QUERY || name === 'constructor' || (name === 'length' && Array.isArray(source))) continue;
			const descriptor = Object.getOwnPropertyDescriptor(object, name)!;
			const value = 'value' in descriptor ? descriptor.value : Reflect.get(source as any, name);
			if (typeof value !== 'function' || (name !== Symbol.iterator && queryCallbacks.has(name)))
				transfer(name, value, descriptor.enumerable);
		}
	}
	for (const name of [
		'id',
		'property',
		'isCollection',
		'name',
		'checkPermission',
		'conditions',
		'select',
		'limit',
		'offset',
		'operator',
		'sort',
	]) {
		if (!seen.has(name)) transfer(name, (source as any)[name]);
	}
	if (Array.isArray(source)) copy.length = source.length;
	if (source instanceof URLSearchParams) {
		for (const name of new Set(URLSearchParams.prototype.keys.call(copy)))
			URLSearchParams.prototype.delete.call(copy, name);
		for (const [name, value] of URLSearchParams.prototype.entries.call(source))
			URLSearchParams.prototype.append.call(copy, name, value);
	}
	if (source instanceof RequestTarget) {
		copyRequestTargetPath(source, copy);
		markDispatchTarget(copy);
	}
	return copy;
}

/** Authorization writes only on a target this dispatch owns, so a caller's query object stays reusable. */
export function dispatchTarget<T>(target: T): T {
	if (isDispatchTarget(target)) return target;
	return copyQueryTarget(target);
}
