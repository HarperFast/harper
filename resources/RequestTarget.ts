import { types as utilTypes } from 'node:util';
import isEqual from 'lodash/isEqual.js';
import harperLogger from '../utility/logging/harper_logger.ts';
import { ServerError } from '../utility/errors/hdbError.ts';
import type { UserRoleDatabasePermissions } from '../security/user.ts';
import type { Conditions, Context, DirectCondition, Id, Select, Sort } from './ResourceInterface.ts';
import { parseQuery } from './search.ts';

export const CLONE_QUERY = Symbol.for('harper.cloneQuery');

const urlSearchParamsIterator = URLSearchParams.prototype[Symbol.iterator];

const clonedQueries = new WeakSet<object>();
const failedQueryFactories = new WeakSet<object>();
const failedQueryControls = new WeakSet<object>();
const materializingSetters = new WeakSet<Function>();
const generatorPrototype = Object.getPrototypeOf(Object.getPrototypeOf((function* () {})()));
const iteratorConstructor = Object.getOwnPropertyDescriptor(
	Object.getPrototypeOf(generatorPrototype),
	'constructor'
)?.get;
const iteratorPrototypes = [
	generatorPrototype,
	Object.getPrototypeOf(generatorPrototype),
	Map.prototype,
	Set.prototype,
];
const queryCallbacks = new Set<string | symbol>([
	Symbol.iterator,
	'next',
	'return',
	'throw',
	'rowFilter',
	'vectorFilter',
	'eventFilter',
	'listener',
]);

function requireCloneHook(name: string | symbol): never {
	throw new ServerError(`Query helper ${String(name)} requires a [CLONE_QUERY]() factory`);
}

export const AUTHORIZATION_SELECT = Symbol.for('harper.authorizationSelect');
export const ATTRIBUTE_PERMISSION_SELECT = Symbol('attributePermissionSelect');
export const FULL_TEXT_READ_PERMISSION = Symbol('fullTextReadPermission');
const queryMetadata = new Set([
	AUTHORIZATION_SELECT,
	ATTRIBUTE_PERMISSION_SELECT,
	FULL_TEXT_READ_PERMISSION,
	Symbol.for('harper.relationshipsListed'),
]);

const plainDispatchTargets = new WeakSet<object>();
export let markDispatchTarget: <T extends object>(target: T) => T;
let isDispatchTarget: (target: any) => boolean;
let copyRequestTarget: (source: RequestTarget) => RequestTarget;
let copyRequestTargetPath: (source: RequestTarget, copy: RequestTarget) => void;

// Reusing a caller-owned query must not lose predicates when its iterator has already been consumed.
const iteratorSnapshots = new WeakMap<object, { values?: any[]; error?: unknown }>();

const ownedReplays = new WeakMap<Function, { source: any; iteratorMethod?: () => Iterator<any> }>();

function snapshotQueryIterator(source: any, iteratorMethod?: () => Iterator<any>): any[] {
	const method = iteratorMethod ?? source[Symbol.iterator];
	const owned = ownedReplays.get(method);
	if (owned) return snapshotQueryIterator(owned.source, owned.iteratorMethod);
	const iterator = method.call(source);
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
	return snapshot.values;
}

function replayIterator(source: any, iteratorMethod?: () => Iterator<any>): IterableIterator<any> {
	return cloneConditions(snapshotQueryIterator(source, iteratorMethod), true)[Symbol.iterator]();
}

function ownedReplay(source: any, iteratorMethod?: () => Iterator<any>): () => IterableIterator<any> {
	const owned = { source, iteratorMethod };
	const replay = () => replayIterator(owned.source, owned.iteratorMethod);
	ownedReplays.set(replay, owned);
	return replay;
}

export function queryIdParts(source: any): any[] {
	const parts = [];
	const values = Array.isArray(source) ? source : snapshotQueryIterator(source);
	for (const part of values) {
		if (typeof part === 'object' && part) break;
		parts.push(part);
	}
	return parts;
}

export function setLoadedFromSource(target: any, loadedFromSource: boolean): void {
	if (target && typeof target === 'object') {
		try {
			Reflect.set(target, 'loadedFromSource', loadedFromSource);
		} catch {
			// A diagnostic write must not interrupt source-fill lock ownership.
		}
	}
}

export function copyQueryConditions(value: any): any {
	if (Array.isArray(value)) return cloneConditions(value, true);
	if (value?.[Symbol.iterator] === urlSearchParamsIterator) return value;
	return value && !Array.isArray(value) && typeof value[Symbol.iterator] === 'function'
		? { [Symbol.iterator]: ownedReplay(value) }
		: value;
}

export function materializeQueryConditions(value: any): any[] {
	const method = value[Symbol.iterator];
	if (method === urlSearchParamsIterator) return Array.from(Reflect.apply(urlSearchParamsIterator, value, []));
	return cloneConditions(snapshotQueryIterator(value, method), true);
}

function copyArrayEntries(source: any[]): any[] {
	const copy: any[] = [];
	for (let index = 0; index < source.length; index++) {
		if (index in source) copy[index] = source[index];
		else copy.length = index + 1;
	}
	return copy;
}

// Planning leaves chainedConditions shared because it only reads their entries.
export function cloneConditions(conditions: any[], admission = false): any[] {
	const result: any[] = [];
	for (let index = 0; index < conditions.length; index++) {
		if (!(index in conditions)) {
			result.length = index + 1;
			continue;
		}
		const condition = conditions[index];
		if (condition == null || typeof condition !== 'object') {
			result[index] = condition;
			continue;
		}
		if (Array.isArray(condition)) {
			const copy = Object.assign(copyArrayEntries(condition), condition);
			if (admission && Array.isArray(copy[1])) copy[1] = copyArrayEntries(copy[1]);
			result[index] = copy;
			continue;
		}
		const copy = { ...condition };
		if (copy.conditions) copy.conditions = cloneConditions(copy.conditions, admission);
		if (admission && copy.chainedConditions) copy.chainedConditions = cloneConditions(copy.chainedConditions, true);
		if (admission) {
			for (const name of ['value', 'search_value', 'attribute', 'search_attribute'])
				if (Array.isArray(copy[name])) copy[name] = copyArrayEntries(copy[name]);
		}
		result[index] = copy;
	}
	return result;
}

type QueryKind = 'query' | 'selector' | 'sort';

export function copySelection(select: any, admission = false, kind: QueryKind = 'selector'): any {
	if (!select || typeof select !== 'object') return select;
	if (admission) {
		if (!Array.isArray(select)) return copyQueryTarget(select, kind);
		const factory = select[CLONE_QUERY];
		const copy = factory === undefined ? copyQueryTargetShell(select) : cloneQueryInstance(select, factory, kind);
		for (let index = 0; index < copy.length; index++) copy[index] = copySelection(copy[index], true, kind);
		return copy;
	}
	if (Array.isArray(select)) {
		const copy = Object.assign([], select);
		for (let index = 0; index < copy.length; index++) copy[index] = copySelection(copy[index]);
		return copy;
	}
	const copy = { ...select };
	if (copy.select) copy.select = copySelection(copy.select);
	if (copy.sort && typeof copy.sort === 'object') copy.sort = copySelection(copy.sort);
	if (copy.next) copy.next = copySelection(copy.next);
	return copy;
}

function copyQueryField(name: string | symbol, value: any): any {
	if (name === 'conditions') return copyQueryConditions(value);
	if ((name === 'attribute' || name === 'search_attribute') && Array.isArray(value)) return copyArrayEntries(value);
	if (name === 'select') return copySelection(value, true);
	if (name === 'sort' || name === 'next') return copySelection(value, true, 'sort');
	return value;
}

function isArrayPrototype(object: any): boolean {
	if (!Array.isArray(object)) return false;
	const constructor = Object.getOwnPropertyDescriptor(object, 'constructor')?.value;
	return (
		typeof constructor === 'function' &&
		constructor.prototype === object &&
		Function.prototype.toString.call(constructor) === Function.prototype.toString.call(Array)
	);
}

function isNativeIteratorMethod(name: string | symbol, value: Function): boolean {
	for (const prototype of iteratorPrototypes) {
		const original = Object.getOwnPropertyDescriptor(prototype, name)?.value;
		if (
			typeof original === 'function' &&
			Function.prototype.toString.call(value) === Function.prototype.toString.call(original)
		)
			return true;
	}
	return false;
}

function canCopyCallback(source: any, name: string | symbol): boolean {
	if (name === Symbol.iterator) return true;
	if ((name === 'next' || name === 'return' || name === 'throw') && typeof source[Symbol.iterator] !== 'function')
		return false;
	if (!queryCallbacks.has(name)) return false;
	const prototype = Object.getPrototypeOf(source);
	const constructor = prototype?.constructor;
	return (
		!constructor ||
		constructor === Object ||
		constructor === Array ||
		constructor === Map ||
		constructor === Set ||
		utilTypes.isGeneratorObject(source) ||
		constructor === RequestTarget ||
		constructor === URLSearchParams ||
		Boolean(
			constructor.prototype &&
			(isObjectPrototype(constructor.prototype) ||
				isArrayPrototype(constructor.prototype) ||
				Function.prototype.toString.call(constructor) === Function.prototype.toString.call(Map) ||
				Function.prototype.toString.call(constructor) === Function.prototype.toString.call(Set))
		)
	);
}

function isObjectPrototype(object: any): boolean {
	if (Object.getPrototypeOf(object) !== null) return false;
	const constructor = Object.getOwnPropertyDescriptor(object, 'constructor')?.value;
	return (
		typeof constructor === 'function' &&
		Function.prototype.toString.call(constructor) === Function.prototype.toString.call(Object)
	);
}

function copyQueryFields(
	source: any,
	stop = Object.prototype,
	skipArrayIndices = false,
	ownKeys?: (string | symbol)[]
): PropertyDescriptorMap {
	const descriptors: PropertyDescriptorMap = Object.create(null);
	const seen = new Set<string | symbol>();
	for (let object = source; object && object !== stop; object = Object.getPrototypeOf(object)) {
		if (object !== source && (isObjectPrototype(object) || isArrayPrototype(object))) break;
		for (const name of object === source && ownKeys ? ownKeys : Reflect.ownKeys(object)) {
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
					(name !== 'constructor' ||
						(object === source && descriptor.value !== Object.getPrototypeOf(source)?.constructor)) &&
					!canCopyCallback(source, name) &&
					!(object !== source && isNativeIteratorMethod(name, descriptor.value))
				)
					requireCloneHook(name);
				if (name === Symbol.iterator && typeof descriptor.value === 'function') {
					descriptors[name] = {
						value: ownedReplay(source),
						writable: true,
						enumerable: descriptor.enumerable,
						configurable: true,
					};
					continue;
				}
				if (object !== source && typeof descriptor.value === 'function') continue;
				descriptors[name] = {
					...descriptor,
					value: copyQueryField(name, descriptor.value),
					writable: true,
					configurable: true,
				};
			} else {
				const nativeConstructor =
					name === 'constructor' &&
					object !== source &&
					descriptor.get &&
					iteratorConstructor &&
					Function.prototype.toString.call(descriptor.get) === Function.prototype.toString.call(iteratorConstructor);
				if (
					descriptor.set &&
					!nativeConstructor &&
					!materializingSetters.has(descriptor.set) &&
					!(typeof name === 'string' && queryControls.has(name))
				)
					requireCloneHook(name);
				const materialize = (receiver: any, value: any) => {
					if (typeof value === 'function' && !nativeConstructor && !canCopyCallback(source, name))
						requireCloneHook(name);
					if (name === Symbol.iterator && typeof value === 'function') {
						const iteratorMethod = value;
						value = ownedReplay(source, iteratorMethod);
					} else value = copyQueryField(name, value);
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
				materializingSetters.add(descriptors[name].set!);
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
			if (#dispatchOwned in target) target.#dispatchOwned = true;
			else plainDispatchTargets.add(target);
			return target;
		};
		isDispatchTarget = (target) =>
			(#dispatchOwned in target && target.#dispatchOwned === true) || plainDispatchTargets.has(target);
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

export function copyQueryTarget<T>(source: T, kind: QueryKind = 'query'): T {
	const factory = (source as any)[CLONE_QUERY];
	const copy: any = factory === undefined ? copyQueryTargetShell(source) : cloneQueryInstance(source, factory, kind);
	if (Array.isArray(copy)) {
		const isConditionArray = (copy as any).name === undefined;
		const entries = isConditionArray ? cloneConditions(copy, true) : copyArrayEntries(copy);
		for (let index = 0; index < copy.length; index++)
			copy[index] = isConditionArray ? entries[index] : copySelection(entries[index], true);
	}
	return copy;
}

function copyQueryTargetShell<T>(source: T): T {
	if (source instanceof RequestTarget) return copyRequestTarget(source) as T;
	const prototype = Object.getPrototypeOf(source);
	if (source instanceof URLSearchParams) {
		const copy = new URLSearchParams(URLSearchParams.prototype.entries.call(source));
		Object.defineProperties(copy, copyQueryFields(source, URLSearchParams.prototype));
		return Object.setPrototypeOf(copy, prototype);
	}
	if (Array.isArray(source)) {
		if (prototype === Array.prototype && !Object.hasOwn(source, 'constructor')) {
			const copy = copyArrayEntries(source);
			const keys = Reflect.ownKeys(source);
			if (
				!utilTypes.isProxy(source) &&
				Object.getPrototypeOf(source) === Array.prototype &&
				keys.length === source.length + 1 &&
				keys[source.length] === 'length'
			)
				return copy as T;
			return Object.defineProperties(copy, copyQueryFields(source, Array.prototype, true, keys)) as T;
		}
		const descriptors = copyQueryFields(source, Array.prototype);
		descriptors.length.configurable = false;
		return Object.setPrototypeOf(Object.defineProperties([], descriptors), prototype);
	}
	return Object.create(prototype, copyQueryFields(source));
}

const queryControls = new Set([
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
	'pathname',
	'search',
	'syncAllowed',
	'sync',
	'explain',
	'count',
	'enforceExecutionOrder',
	'lazy',
	'parseError',
	'noCacheStore',
	'noCache',
	'onlyIfCached',
	'staleIfError',
	'mustRevalidate',
	'replicateTo',
	'replicateFrom',
	'replicatedConfirmation',
	'originatingOperation',
	'previousResidency',
	'loadedFromSource',
	'createdNewId',
	'subscribe',
	'allowFullScan',
	'allowConditionsOnDynamicAttributes',
	'snapshot',
	'ensureLoaded',
	'rowFilter',
	'vectorFilter',
	'eventFilter',
	'listener',
	'includeDescendants',
	'onlyChildren',
	'includeSuperseded',
	'rawEvents',
	'startTime',
	'previousCount',
	'omitCurrent',
	'resume',
	'filterKey',
	'checkpointInterval',
	'supportsTransactions',
	'databaseGeneration',
	'checkRetention',
	'reportProgress',
	'asArray',
	'forceNulls',
]);
const sortControls = new Set([
	'attribute',
	'target',
	'text',
	'distance',
	'ef',
	'filterExpansion',
	'maxIndexLagMilliseconds',
	'waitForIndexMilliseconds',
	'descending',
	'next',
]);
const writableQueryControls = new Set(['id', 'property', 'select', 'checkPermission']);

function queryControlError(target: any, name: string | symbol): never {
	const prototype = Object.getPrototypeOf(target);
	const factory = target[CLONE_QUERY];
	const key = prototype && !isObjectPrototype(prototype) ? prototype : typeof factory === 'function' ? factory : target;
	if (!failedQueryControls.has(key)) {
		failedQueryControls.add(key);
		try {
			harperLogger.warn(`Query control ${String(name)} did not preserve its assigned value`);
		} catch {}
	}
	throw new ServerError(`Query control ${String(name)} must preserve its assigned value`);
}

export function setQueryControl(target: any, name: string | symbol, value: any): void {
	let actual: any;
	try {
		if (!Reflect.set(target, name, value)) queryControlError(target, name);
		actual = Reflect.get(target, name);
	} catch {
		queryControlError(target, name);
	}
	if (actual === value) return;
	if (name === 'select') {
		if (Array.isArray(value) && Array.isArray(actual)) {
			const keys = Reflect.ownKeys(value);
			if (
				keys.length === Reflect.ownKeys(actual).length &&
				keys.every((key) => Object.hasOwn(actual, key) && actual[key] === value[key])
			)
				return;
		}
	} else if (isEqual(actual, value)) return;
	queryControlError(target, name);
}

export function clearQueryControl(target: any, name: string): void {
	if (Object.hasOwn(target, name)) {
		const descriptor = Object.getOwnPropertyDescriptor(target, name)!;
		const prototype = Object.getPrototypeOf(target);
		if ('value' in descriptor && descriptor.configurable && !(prototype && name in prototype))
			Reflect.deleteProperty(target, name);
	}
	if (name in target) setQueryControl(target, name, undefined);
}

function cloneQueryInstance<T>(source: T, factory: any, kind: QueryKind): T {
	if (typeof factory !== 'function') throw new ServerError('CLONE_QUERY must be a synchronous factory');
	let copy: any;
	try {
		copy = factory.call(source);
	} catch (error) {
		const prototype = Object.getPrototypeOf(source);
		const key = !prototype || isObjectPrototype(prototype) ? factory : prototype;
		if (!failedQueryFactories.has(key)) {
			failedQueryFactories.add(key);
			try {
				harperLogger.warn('CLONE_QUERY factory failed', error);
			} catch {}
		}
		throw new ServerError('CLONE_QUERY failed to construct a query');
	}
	if (copy && typeof copy.then === 'function') {
		Promise.resolve(copy).catch(() => {});
		throw new ServerError('CLONE_QUERY must return a query synchronously');
	}
	if (
		!copy ||
		typeof copy !== 'object' ||
		!Object.isExtensible(copy) ||
		copy === source ||
		clonedQueries.has(copy) ||
		Object.getPrototypeOf(copy) !== Object.getPrototypeOf(source) ||
		Array.isArray(copy) !== Array.isArray(source) ||
		isDispatchTarget(copy)
	)
		throw new ServerError('CLONE_QUERY must return a fresh query with the same prototype and native shape');
	clonedQueries.add(copy);
	const controls = kind === 'sort' ? sortControls : queryControls;
	const canonical = (name: string | symbol) =>
		typeof name === 'string'
			? controls.has(name) || (Array.isArray(source) && String(Number(name) >>> 0) === name && name !== '4294967295')
			: queryMetadata.has(name);
	const seen = new Set<string | symbol>();
	const transfer = (name: string | symbol, original: any, enumerable = true) => {
		if (typeof original === 'function') {
			if (
				typeof name === 'string' &&
				controls.has(name) &&
				!queryCallbacks.has(name) &&
				!(name === 'sort' && original === URLSearchParams.prototype.sort)
			)
				throw new ServerError(`CLONE_QUERY query control ${name} must contain data`);
			if (name !== Symbol.iterator && queryCallbacks.has(name) && typeof Reflect.get(copy, name) !== 'function')
				throw new ServerError(`CLONE_QUERY must reconstruct callback ${String(name)}`);
			return;
		}
		if (!canonical(name) && (name in copy || (original !== null && typeof original === 'object'))) return;
		let descriptor: PropertyDescriptor | undefined;
		for (let object = copy; object; object = Object.getPrototypeOf(object)) {
			descriptor = Object.getOwnPropertyDescriptor(object, name);
			if (descriptor) break;
		}
		if (
			name === 'conditions' &&
			original &&
			!Array.isArray(original) &&
			typeof original[Symbol.iterator] === 'function'
		) {
			if (descriptor && !('value' in descriptor) && !descriptor.set)
				throw new ServerError('CLONE_QUERY requires a conditions setter for iterable predicates');
			const fresh = Reflect.get(copy, name);
			if (!fresh || Array.isArray(fresh) || typeof fresh[Symbol.iterator] !== 'function')
				throw new ServerError('CLONE_QUERY must reconstruct iterable conditions');
			if (descriptor && !('value' in descriptor)) {
				const { get, set } = descriptor;
				Object.defineProperty(copy, name, {
					get() {
						const value = get?.call(this);
						return Array.isArray(value) ? value : copyQueryConditions(value);
					},
					set(value) {
						set!.call(this, copyQueryConditions(value));
					},
					enumerable: descriptor.enumerable,
					configurable: true,
				});
			} else
				Object.defineProperty(copy, name, {
					value: copyQueryConditions(fresh),
					writable: true,
					enumerable,
					configurable: true,
				});
			return;
		}
		if (descriptor && !('value' in descriptor) && !descriptor.set) {
			if (typeof name === 'string' && writableQueryControls.has(name))
				throw new ServerError(`CLONE_QUERY requires writable query control ${String(name)}`);
			if (!isEqual(Reflect.get(copy, name), original))
				throw new ServerError(`CLONE_QUERY must preserve readonly query control ${String(name)}`);
			return;
		}
		const value = copyQueryField(name, original);
		if (descriptor && !('value' in descriptor)) {
			setQueryControl(copy, name, value);
		} else Object.defineProperty(copy, name, { value, writable: true, enumerable, configurable: true });
	};
	for (let object: any = source; object && object !== Object.prototype; object = Object.getPrototypeOf(object)) {
		if (object !== source && (isObjectPrototype(object) || isArrayPrototype(object))) break;
		if (object === RequestTarget.prototype || object === URLSearchParams.prototype || object === Array.prototype) break;
		for (const name of Reflect.ownKeys(object)) {
			if (seen.has(name)) continue;
			seen.add(name);
			if (name === CLONE_QUERY || name === 'constructor' || (name === 'length' && Array.isArray(source))) continue;
			const descriptor = Object.getOwnPropertyDescriptor(object, name)!;
			if ('value' in descriptor) transfer(name, descriptor.value, descriptor.enumerable);
			else if (canonical(name)) transfer(name, Reflect.get(source as any, name), descriptor.enumerable);
		}
	}
	for (const name of Reflect.ownKeys(copy))
		if (!seen.has(name) && canonical(name)) transfer(name, (source as any)[name]);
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
