import { loadAddon } from './addon.ts';

/**
 * What a RocksDB compaction may remove from a table's primary records. A rule left out removes nothing.
 * A compaction removes one key and nothing else, and reads no lock: native/README.md lists what a store
 * has to guarantee while either rule is on.
 */
export interface RecordFilterRules {
	/**
	 * Remove a record once the expiry in its header, plus `graceMs`, has passed. Not for a table with
	 * indexes or a source, and `graceMs` must be at least the table's eviction time in milliseconds.
	 */
	expiration?: { graceMs: number };
	/**
	 * Remove a deleted record's row once its version is `retentionMs` old, which must be at least as
	 * long as anything still needs the deletion.
	 */
	tombstone?: { retentionMs: number };
}

/** The rules a filter applies now, as every thread of the process sees them. */
export interface RecordFilterState extends RecordFilterRules {
	/** True once any thread called `stopRecordFilterExpiration`: the expiration rule stays off. */
	expirationStopped: boolean;
	/**
	 * The shortest `graceMs` the expiration rule has had in this process, which is its first, or
	 * `Infinity` if it was never on. A compaction that started before the rule was stopped can still remove a record whose expiry
	 * plus this has passed.
	 */
	lowestGraceMs: number;
}

declare const recordFilterBrand: unique symbol;
/**
 * A record filter for rocksdb-js's `compactionFilter: { native }` open option. Every thread gets the
 * filter at the same address for the same database path and store name, which is what rocksdb-js compares.
 */
export type RecordFilter = { readonly [recordFilterBrand]: true };

interface NativeBinding {
	recordHeader: Readonly<Record<string, number>>;
	createRecordFilter(databasePath: string, storeName: string): RecordFilter;
	setRecordFilterRules(filter: RecordFilter, graceMs: number | undefined, retentionMs: number | undefined): void;
	stopRecordFilterExpiration(filter: RecordFilter): void;
	resetRecordFilterExpiration(databasePath: string): void;
	recordFilterRules(filter: RecordFilter): {
		graceMs: number;
		retentionMs: number;
		expirationStopped: boolean;
		lowestGraceMs: number;
	};
	recordFilterAddress(filter: RecordFilter): bigint;
	recordRemovableAfter(filter: RecordFilter, key: Uint8Array, value: Uint8Array): number;
}

let native: NativeBinding | undefined;

// On first use, not on import: a caller that can do without a filter has to be able to catch this.
function binding(): NativeBinding {
	if (!native) {
		const part = loadAddon().compaction as NativeBinding | undefined;
		if (!part) {
			throw new Error('This harper.node was built before its compaction part: run npm run build:native');
		}
		native = part;
	}
	return native;
}

/** The primary-record header constants the native function is compiled with. */
export function recordHeader(): Readonly<Record<string, number>> {
	return binding().recordHeader;
}

const RULES: Record<string, string> = { expiration: 'graceMs', tombstone: 'retentionMs' };

// Own properties of plain objects only, hidden ones included: a rule decides what a compaction deletes,
// so neither an inherited property nor a misspelled one may pass unnoticed.
function isPlainObject(value: unknown): value is object {
	if (value === null || typeof value !== 'object') return false;
	const prototype = Object.getPrototypeOf(value);
	return prototype === Object.prototype || prototype === null;
}

function allKeys(object: object): (string | symbol)[] {
	const keys = Reflect.ownKeys(object);
	for (const key in object) {
		if (!Object.hasOwn(object, key)) keys.push(key);
	}
	return keys;
}

function ownOrAbsent(object: object, name: string): unknown {
	if (Object.hasOwn(object, name)) return (object as Record<string, unknown>)[name];
	if (name in object) throw new TypeError(`${name} must be an own property`);
	return undefined;
}

function ruleDuration(rules: object, rule: string): number | undefined {
	const option = RULES[rule];
	const settings = ownOrAbsent(rules, rule);
	if (settings === undefined) return undefined;
	if (!isPlainObject(settings)) {
		throw new TypeError(`The ${rule} rule must be a plain object with ${option}`);
	}
	for (const key of allKeys(settings)) {
		if (key !== option) throw new TypeError(`Unknown ${rule} rule option ${String(key)}`);
	}
	const duration = ownOrAbsent(settings, option);
	if (typeof duration !== 'number' || !Number.isFinite(duration) || duration < 0) {
		throw new TypeError(`${rule}.${option} must be a finite number of milliseconds, 0 or more`);
	}
	return duration;
}

/**
 * The filter of one store of one database, created with no rule: it removes nothing until
 * `setRecordFilterRules`. Pass it on every open of that store, as `compactionFilter: { native: filter }`.
 */
export function createRecordFilter(databasePath: string, storeName: string): RecordFilter {
	if (typeof databasePath !== 'string' || !databasePath) throw new TypeError('The database path must be a string');
	if (typeof storeName !== 'string') throw new TypeError('The store name must be a string');
	return binding().createRecordFilter(databasePath, storeName);
}

/**
 * Sets the rules of `filter` for every thread, at once for compactions already running. The tombstone
 * rule is replaced, and turned off when left out. The expiration rule's grace is only ever raised: a
 * shorter one, or leaving the rule out, changes nothing, so a thread that still holds an older eviction
 * time cannot shorten what another published. Only `stopRecordFilterExpiration` turns the rule off.
 */
export function setRecordFilterRules(filter: RecordFilter, rules: RecordFilterRules): void {
	if (!isPlainObject(rules)) {
		throw new TypeError('Record filter rules must be a plain object');
	}
	for (const key of allKeys(rules)) {
		if (typeof key !== 'string' || !Object.hasOwn(RULES, key)) {
			throw new TypeError(`Unknown record filter rule ${String(key)}`);
		}
	}
	binding().setRecordFilterRules(filter, ruleDuration(rules, 'expiration'), ruleDuration(rules, 'tombstone'));
}

/**
 * Turns the expiration rule of `filter` off for the rest of the process: from here every call a
 * compaction makes keeps an expiring record. A compaction that started earlier can still remove what it
 * was already told it may; see `RecordFilterState.lowestGraceMs`.
 */
export function stopRecordFilterExpiration(filter: RecordFilter): void {
	binding().stopRecordFilterExpiration(filter);
}

/**
 * Turns the expiration rule off for every store of the database at `databasePath`, until rules are set
 * again. For whoever opens a database: the filters outlive every handle, and a restore can put other
 * files at the same path. A rule that was stopped stays stopped.
 */
export function resetRecordFilterExpiration(databasePath: string): void {
	if (typeof databasePath !== 'string' || !databasePath) throw new TypeError('The database path must be a string');
	binding().resetRecordFilterExpiration(databasePath);
}

export function recordFilterState(filter: RecordFilter): RecordFilterState {
	const { graceMs, retentionMs, expirationStopped, lowestGraceMs } = binding().recordFilterRules(filter);
	const state: RecordFilterState = { expirationStopped, lowestGraceMs };
	if (graceMs >= 0 && !expirationStopped) state.expiration = { graceMs };
	if (retentionMs >= 0) state.tombstone = { retentionMs };
	return state;
}

/** The address rocksdb-js receives for `filter`. */
export function recordFilterAddress(filter: RecordFilter): bigint {
	return binding().recordFilterAddress(filter);
}

/**
 * The time, in milliseconds since the epoch, after which a compaction may remove `value`, or `Infinity`
 * for a value it keeps: the answer of the same call rocksdb-js makes. For tests and diagnostics.
 */
export function removableAfter(filter: RecordFilter, key: Uint8Array, value: Uint8Array): number {
	return binding().recordRemovableAfter(filter, key, value);
}
