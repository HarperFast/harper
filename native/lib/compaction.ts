import { loadAddon } from './addon.ts';

/**
 * What a RocksDB compaction may remove from a table's primary records. A rule left out removes nothing.
 * A compaction removes one key and nothing else, and reads no lock: native/README.md lists what a column
 * family has to guarantee before it may be opened with either rule.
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

declare const recordFilterBrand: unique symbol;
/**
 * A record filter for rocksdb-js's `compactionFilter: { native }` open option. Equal rules give every
 * thread a filter at the same address, which is what rocksdb-js compares.
 */
export type RecordFilter = { readonly [recordFilterBrand]: true };

interface NativeBinding {
	recordHeader: Readonly<Record<string, number>>;
	createRecordFilter(graceMs: number | undefined, retentionMs: number | undefined): RecordFilter;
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
 * The filter for `rules`. A filter that removes nothing is refused: rocksdb-js cannot tell that from one
 * that does, so opening a column family with it would stop a later open from turning a rule on. Open
 * with `compactionFilter: {}` instead.
 */
export function createRecordFilter(rules: RecordFilterRules): RecordFilter {
	if (!isPlainObject(rules)) {
		throw new TypeError('Record filter rules must be a plain object');
	}
	for (const key of allKeys(rules)) {
		if (typeof key !== 'string' || !Object.hasOwn(RULES, key)) {
			throw new TypeError(`Unknown record filter rule ${String(key)}`);
		}
	}
	const graceMs = ruleDuration(rules, 'expiration');
	const retentionMs = ruleDuration(rules, 'tombstone');
	if (graceMs === undefined && retentionMs === undefined) {
		throw new TypeError('A record filter needs an expiration or a tombstone rule');
	}
	return binding().createRecordFilter(graceMs, retentionMs);
}

/** The address rocksdb-js receives for `filter`; equal for equal rules on every thread. */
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
