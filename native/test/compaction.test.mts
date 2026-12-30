import { currentTarget } from '../lib/addon.ts';
import {
	createRecordFilter,
	recordFilterAddress,
	recordFilterState,
	resetRecordFilterExpiration,
	setRecordFilterRules,
	stopRecordFilterExpiration,
	recordHeader as recordHeaderConstants,
	removableAfter,
	type RecordFilter,
	type RecordFilterRules,
} from '../lib/compaction.ts';
import assert from 'node:assert';
import { existsSync } from 'node:fs';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { Worker } from 'node:worker_threads';

const recordHeader = recordHeaderConstants();
const KEY = Buffer.from('key');
const VERSION = 1_795_000_000_000.5;
const EXPIRES_AT = VERSION + 60_000;
const GRACE = 5_000;
const RETENTION = 86_400_000;
const NIL = Buffer.from([recordHeader.MSGPACK_NIL]);
const BODY = Buffer.from([0x81, 0xa2, 0x69, 0x64, 0x01]);
const FLAG_BITS = Array.from({ length: 24 }, (_, bit) => 2 ** bit);

const DATABASE = '/compaction-test';
let stores = 0;
/** A filter of a store no other test names, with `rules` set. */
function filterWith(rules: RecordFilterRules): RecordFilter {
	const filter = createRecordFilter(DATABASE, `store-${stores++}`);
	setRecordFilterRules(filter, rules);
	return filter;
}

const expirationOnly = filterWith({ expiration: { graceMs: GRACE } });
const tombstoneOnly = filterWith({ tombstone: { retentionMs: RETENTION } });
const both = filterWith({ expiration: { graceMs: GRACE }, tombstone: { retentionMs: RETENTION } });
const EXPIRY_DEADLINE = EXPIRES_AT + GRACE;
const RETENTION_DEADLINE = VERSION + RETENTION;

interface Row {
	version?: number;
	leadingByte?: number;
	tag?: number;
	flags?: number;
	expiresAt?: number;
	replicaDeadline?: number;
	residencyId?: number;
	residencySlot?: number;
	nodeId?: number;
	refs?: number;
	refCount?: number;
	body?: Uint8Array;
}

/** A primary row laid out as storage-format.md describes, independently of RecordEncoder. */
function row(fields: Row = {}): Buffer {
	let flags = fields.flags ?? 0;
	const payload: Buffer[] = [];
	const float64 = (value: number) => {
		const bytes = Buffer.alloc(8);
		bytes.writeDoubleBE(value);
		payload.push(bytes);
	};
	const uint = (value: number, size: number) => {
		const bytes = Buffer.alloc(size);
		bytes.writeUIntBE(value, 0, size);
		payload.push(bytes);
	};
	if (fields.expiresAt !== undefined) {
		flags |= recordHeader.HAS_EXPIRATION;
		float64(fields.expiresAt);
	}
	if (fields.replicaDeadline !== undefined) {
		flags |= recordHeader.HAS_REPLICA_DEADLINE;
		float64(fields.replicaDeadline);
	}
	if (fields.residencyId !== undefined) {
		flags |= recordHeader.HAS_RESIDENCY_ID;
		uint(fields.residencyId, 4);
	}
	if (fields.residencySlot !== undefined) {
		flags |= recordHeader.HAS_RESIDENCY_SLOT;
		uint(fields.residencySlot, 2);
	}
	if (fields.nodeId !== undefined) {
		flags |= recordHeader.HAS_NODE_ID;
		uint(fields.nodeId, 4);
	}
	if (fields.refs !== undefined) {
		flags |= recordHeader.HAS_ADDITIONAL_AUDIT_REFS;
		uint(fields.refCount ?? fields.refs, 1);
		for (let index = 0; index < fields.refs; index++) {
			float64(VERSION - index);
			uint(index + 1, 4);
		}
	}
	const head = Buffer.alloc(12);
	head.writeDoubleBE(fields.version ?? VERSION);
	if (fields.leadingByte !== undefined) head[0] = fields.leadingByte;
	head.writeUInt32BE(((fields.tag ?? recordHeader.ACTION_32_BIT) << 24) | flags, 8);
	return Buffer.concat([head, ...payload, fields.body ?? BODY]);
}

const expired = (fields: Row = {}) => row({ expiresAt: EXPIRES_AT, ...fields });
const tombstone = (fields: Row = {}) => row({ flags: recordHeader.NULL_RECORD, body: NIL, ...fields });
const deadline = (filter: RecordFilter, value: Uint8Array) => removableAfter(filter, KEY, value);

describe('record filter rules', () => {
	const target = createRecordFilter(DATABASE, 'validation');
	const setRules = (rules: object) => setRecordFilterRules(target, rules as RecordFilterRules);

	it('refuses anything but finite durations of 0 or more', () => {
		for (const duration of [-1, NaN, Infinity, -Infinity, '5', null, undefined, 5n, {}]) {
			assert.throws(() => setRules({ expiration: { graceMs: duration as number } }), /expiration\.graceMs must/);
			assert.throws(() => setRules({ tombstone: { retentionMs: duration as number } }), /tombstone\.retentionMs must/);
		}
		assert.throws(() => setRules({ expiration: {} as { graceMs: number } }), /expiration\.graceMs must/);
	});

	it('refuses unknown rules and options, hidden and inherited ones included', () => {
		assert.throws(() => setRules({ expiry: { graceMs: 0 } } as object), /Unknown record filter rule expiry/);
		assert.throws(
			() => setRules({ tombstone: { retentionMs: 0, graceMs: 0 } } as object),
			/Unknown tombstone rule option graceMs/
		);
		assert.throws(
			() => setRules({ expiration: { graceMs: 0, excludeFlags: 1 } } as object),
			/Unknown expiration rule option excludeFlags/
		);
		const hidden = Object.defineProperty({ tombstone: { retentionMs: 0 } }, 'expiraton', { value: { graceMs: 0 } });
		assert.throws(() => setRules(hidden), /Unknown record filter rule expiraton/);
		assert.throws(
			() => setRules({ [Symbol('expiration')]: { graceMs: 0 }, tombstone: { retentionMs: 0 } } as object),
			/Unknown record filter rule Symbol\(expiration\)/
		);
		const inherited = Object.assign(Object.create({ expiraton: { graceMs: 0 } }), { tombstone: { retentionMs: 0 } });
		assert.throws(() => setRules(inherited), /Record filter rules must be a plain object/);
		const polluted = Object.prototype as { expiration?: object; expiraton?: object };
		polluted.expiration = { graceMs: 0 };
		polluted.expiraton = { graceMs: 0 };
		try {
			assert.throws(() => setRules({ tombstone: { retentionMs: 0 } }), /Unknown record filter rule expiraton/);
			delete polluted.expiraton;
			assert.throws(() => setRules({ tombstone: { retentionMs: 0 } }), /expiration must be an own property/);
		} finally {
			delete polluted.expiration;
			delete polluted.expiraton;
		}
		let read = false;
		const inheritedOption = {
			expiration: Object.create({
				get graceMs() {
					read = true;
					return 0;
				},
			}),
		};
		assert.throws(() => setRules(inheritedOption), /expiration rule must be a plain object/);
		assert.strictEqual(read, false);
	});

	it('refuses rules that are not objects, and a database or store that is not a string', () => {
		for (const rules of [null, undefined, 5, 'rules', []]) {
			assert.throws(() => setRules(rules as object), /Record filter rules must be a plain object/);
		}
		for (const rule of [null, 5, [], 'x']) {
			assert.throws(() => setRules({ expiration: rule } as object), /expiration rule must be a plain object/);
		}
		for (const name of [undefined, null, 5, {}, '']) {
			assert.throws(() => createRecordFilter(name as string, 'store'), /database path must be a string/);
		}
		for (const name of [undefined, null, 5, {}]) {
			assert.throws(() => createRecordFilter(DATABASE, name as string), /store name must be a string/);
		}
	});

	it('leaves the rules as they were when it refuses new ones', () => {
		const filter = filterWith({ expiration: { graceMs: GRACE } });
		assert.throws(() =>
			setRecordFilterRules(filter, { expiration: { graceMs: GRACE * 3 }, tombstone: { retentionMs: -1 } })
		);
		assert.deepStrictEqual(recordFilterState(filter).expiration, { graceMs: GRACE });
	});

	it('refuses a value that is not a record filter', () => {
		for (const value of [{}, null, undefined, 5, 'filter', Buffer.alloc(32)]) {
			assert.throws(() => recordFilterAddress(value as unknown as RecordFilter), /Expected a record filter/);
			assert.throws(() => deadline(value as unknown as RecordFilter, expired()), /Expected a record filter/);
		}
		assert.throws(() => removableAfter(both, 'key' as unknown as Uint8Array, expired()), /key must be/);
		assert.throws(() => removableAfter(both, KEY, new Uint16Array(16) as unknown as Uint8Array), /value must be/);
		const shared = new Uint8Array(new SharedArrayBuffer(32));
		assert.throws(() => removableAfter(both, shared, expired()), /key must be .* not shared/);
		assert.throws(() => removableAfter(both, KEY, shared), /value must be .* not shared/);
	});
});

describe('record filter deadline', () => {
	it('is the expiry plus the grace for a record that expires', () => {
		assert.strictEqual(deadline(expirationOnly, expired()), EXPIRY_DEADLINE);
		assert.strictEqual(deadline(both, expired()), EXPIRY_DEADLINE);
		assert.strictEqual(deadline(filterWith({ expiration: { graceMs: 0 } }), expired()), EXPIRES_AT);
	});

	it('is never for a record with no expiry, and for every record when the expiration rule is off', () => {
		assert.strictEqual(deadline(both, row()), Infinity);
		assert.strictEqual(deadline(tombstoneOnly, expired()), Infinity);
	});

	it('is the version plus the retention for a deleted record', () => {
		assert.strictEqual(deadline(tombstoneOnly, tombstone()), RETENTION_DEADLINE);
		assert.strictEqual(deadline(both, tombstone()), RETENTION_DEADLINE);
		assert.strictEqual(deadline(filterWith({ tombstone: { retentionMs: 0 } }), tombstone()), VERSION);
		assert.strictEqual(deadline(expirationOnly, tombstone()), Infinity);
	});

	it('never lets an expiry end a deleted record before its retention', () => {
		const expiredTombstone = tombstone({ expiresAt: VERSION + 1 });
		assert.strictEqual(deadline(both, expiredTombstone), RETENTION_DEADLINE);
		assert.strictEqual(deadline(expirationOnly, expiredTombstone), Infinity);
	});

	it('reads a deleted record written before NULL_RECORD existed by its body', () => {
		assert.strictEqual(deadline(tombstoneOnly, row({ body: NIL, nodeId: 3 })), RETENTION_DEADLINE);
		const unmarkedExpired = row({ body: NIL, expiresAt: VERSION + 1 });
		assert.strictEqual(deadline(expirationOnly, unmarkedExpired), Infinity);
		assert.strictEqual(deadline(both, unmarkedExpired), RETENTION_DEADLINE);
	});

	it('is never for a row whose NULL_RECORD flag and body disagree', () => {
		assert.strictEqual(deadline(both, expired({ flags: recordHeader.NULL_RECORD })), Infinity);
		assert.strictEqual(deadline(both, tombstone({ body: Buffer.from([recordHeader.MSGPACK_NIL, 0]) })), Infinity);
	});

	it('is never for a row whose body is a null with more after it, marked or not', () => {
		const unmarked = expired({ body: Buffer.from([recordHeader.MSGPACK_NIL, 0]) });
		assert.strictEqual(deadline(both, unmarked), Infinity);
		assert.strictEqual(deadline(expirationOnly, unmarked), Infinity);
	});

	it("is never for Harper's own rows in a table's store, whose keys are symbols", () => {
		const symbolKey = Buffer.from([recordHeader.SYMBOL_KEY_LEADING_BYTE, 0x69, 0x64]);
		const binaryKey = Buffer.from([recordHeader.SYMBOL_KEY_LEADING_BYTE, 0xff]);
		for (const key of [symbolKey, binaryKey, Buffer.alloc(0)]) {
			assert.strictEqual(removableAfter(both, key, expired()), Infinity);
			assert.strictEqual(removableAfter(both, key, tombstone()), Infinity);
		}
		assert.strictEqual(removableAfter(both, Buffer.from([0x1b, 2, 0x61]), expired()), EXPIRY_DEADLINE);
	});

	it('is never for a row too long to be a deleted record when only those are removable', () => {
		const longest = { expiresAt: EXPIRES_AT, residencyId: 7, residencySlot: 2, nodeId: 3 };
		assert.strictEqual(tombstone(longest).length, 31);
		assert.strictEqual(deadline(tombstoneOnly, tombstone(longest)), RETENTION_DEADLINE);
		assert.strictEqual(deadline(tombstoneOnly, expired({ ...longest, body: NIL.subarray(0, 0) })), Infinity);
		assert.strictEqual(deadline(tombstoneOnly, expired({ body: Buffer.alloc(300, 0x81) })), Infinity);
		assert.strictEqual(deadline(both, row({ body: Buffer.alloc(300, 0x81) })), Infinity);
		assert.strictEqual(deadline(both, expired({ body: Buffer.alloc(300, 0x81) })), EXPIRY_DEADLINE);
	});

	it('is unchanged by flags whose row leaves nothing behind when removed', () => {
		const payloads: Row = { residencyId: 7, residencySlot: 0, nodeId: 3 };
		const informational = recordHeader.LOCAL_ONLY | recordHeader.VERSION_REUSED | recordHeader.FULL_WRITE_HEAD;
		assert.strictEqual(deadline(both, expired({ ...payloads, flags: informational })), EXPIRY_DEADLINE);
		assert.strictEqual(
			deadline(both, tombstone({ ...payloads, flags: informational | recordHeader.NULL_RECORD })),
			RETENTION_DEADLINE
		);
		const seen =
			informational |
			recordHeader.NULL_RECORD |
			recordHeader.HAS_EXPIRATION |
			recordHeader.HAS_RESIDENCY_ID |
			recordHeader.HAS_RESIDENCY_SLOT |
			recordHeader.HAS_NODE_ID;
		assert.strictEqual(seen, recordHeader.REMOVABLE_FLAGS);
	});

	it('is never for a row carrying any other flag, assigned or not', () => {
		const kept = FLAG_BITS.filter((flag) => !(flag & recordHeader.REMOVABLE_FLAGS));
		for (const name of ['INVALIDATED', 'REPLICA', 'EVICTED', 'HAS_STRUCTURE_UPDATE', 'HAS_BLOBS']) {
			assert.ok(kept.includes(recordHeader[name]), name);
		}
		assert.strictEqual(kept.length, 24 - 8);
		const withPayload = [recordHeader.HAS_REPLICA_DEADLINE, recordHeader.HAS_ADDITIONAL_AUDIT_REFS];
		for (const flag of kept) {
			if (withPayload.includes(flag)) continue;
			assert.strictEqual(deadline(both, expired({ flags: flag })), Infinity, `0x${flag.toString(16)}`);
			assert.strictEqual(
				deadline(both, tombstone({ flags: flag | recordHeader.NULL_RECORD })),
				Infinity,
				`0x${flag.toString(16)}`
			);
		}
		assert.strictEqual(deadline(both, expired({ flags: recordHeader.REPLICA, replicaDeadline: VERSION })), Infinity);
		assert.strictEqual(deadline(both, expired({ replicaDeadline: VERSION })), Infinity);
	});

	it('is never for a row that carries audit references', () => {
		for (const refs of [1, 3, 21]) {
			assert.strictEqual(deadline(both, expired({ refs })), Infinity);
			assert.strictEqual(deadline(both, tombstone({ refs })), Infinity);
			assert.strictEqual(deadline(both, row({ refs, body: NIL })), Infinity);
		}
	});

	it('is never for a value that does not begin with a current version and the tag', () => {
		for (const fields of [
			{ leadingByte: 0x41 },
			{ leadingByte: 0x02 },
			{ leadingByte: 0xc2 },
			{ tag: 0x0f },
			{ tag: 0 },
		]) {
			assert.strictEqual(deadline(both, expired(fields)), Infinity);
			assert.strictEqual(deadline(both, tombstone(fields)), Infinity);
		}
		for (const value of [BODY, Buffer.from([0x25, ...Buffer.alloc(40, 0x0e)]), Buffer.from('B'.repeat(40))]) {
			assert.strictEqual(deadline(both, value), Infinity);
		}
	});

	it('never lets a row be removed whose version is not a time Harper could have written', () => {
		const earliest = recordHeader.EARLIEST_REMOVABLE_VERSION;
		const day = recordHeader.VERSION_CLOCK_ALLOWANCE_MS;
		assert.strictEqual(earliest, Date.UTC(2017, 0, 1));
		for (const version of [2 ** 33, earliest - 1]) {
			assert.strictEqual(deadline(both, tombstone({ version })), Infinity, String(version));
			assert.strictEqual(deadline(both, expired({ version })), Infinity, String(version));
		}
		assert.strictEqual(deadline(both, tombstone({ version: earliest })), earliest + RETENTION);
		assert.strictEqual(deadline(both, expired({ version: earliest })), EXPIRY_DEADLINE);
		// rocksdb-js removes only what is due before the current time, so these bound the version by the clock
		const ahead = Date.now() + day + 60_000;
		assert.ok(deadline(both, tombstone({ version: ahead })) > Date.now() + day);
		assert.strictEqual(deadline(both, expired({ version: EXPIRY_DEADLINE + day })), EXPIRY_DEADLINE);
		assert.strictEqual(deadline(both, expired({ version: EXPIRY_DEADLINE + day + 1 })), Infinity);
		assert.strictEqual(deadline(both, expired({ version: ahead, expiresAt: 0 })), Infinity);
	});

	it('keeps a headerless value that spells a header unless its first bytes also spell a recent time', () => {
		const structured = Buffer.from([0x42, 0, 0, 0, 0, 0, 0, 0, 0x0e, 0x08, 0, 0, 0xc0]);
		assert.strictEqual(deadline(tombstoneOnly, structured), Infinity);
		structured.writeDoubleBE(VERSION);
		assert.strictEqual(deadline(tombstoneOnly, structured), RETENTION_DEADLINE);
	});

	it('is never for an expiry that is not a time, or that passed more than a day before the row was written', () => {
		for (const expiresAt of [-1, -Number.MIN_VALUE, NaN, Infinity, -Infinity, 0, -0]) {
			assert.strictEqual(deadline(both, expired({ expiresAt })), Infinity, String(expiresAt));
		}
		assert.strictEqual(deadline(both, expired({ expiresAt: Number.MAX_VALUE })), Number.MAX_VALUE);
	});

	it('is never for a header that is cut short, has no body, or runs past its value', () => {
		const bare = expired({ body: Buffer.alloc(0) });
		assert.strictEqual(bare.length, 20);
		for (let length = 0; length <= bare.length; length++) {
			assert.strictEqual(deadline(both, bare.subarray(0, length)), Infinity, `expired, ${length} bytes`);
		}
		const full = tombstone({ expiresAt: VERSION, residencyId: 7, residencySlot: 2, nodeId: 3 });
		assert.strictEqual(deadline(both, full), RETENTION_DEADLINE);
		for (let length = 0; length < full.length; length++) {
			assert.strictEqual(deadline(both, full.subarray(0, length)), Infinity, `deleted, ${length} bytes`);
		}
		assert.strictEqual(deadline(both, new Uint8Array(0)), Infinity);
	});

	it('reads a view into a larger buffer', () => {
		const padded = Buffer.concat([Buffer.alloc(7, 0xff), tombstone(), Buffer.alloc(9, 0xff)]);
		assert.strictEqual(deadline(both, padded.subarray(7, 7 + 13)), RETENTION_DEADLINE);
		assert.strictEqual(deadline(both, new Uint8Array(padded.buffer, padded.byteOffset + 7, 14)), Infinity);
	});
});

const RECORD_ENCODER = new URL('../../resources/RecordEncoder.ts', import.meta.url);
// AddressSanitizer runs the tests on a copy of native/ without Harper's sources, and Harper itself does
// not run on musl. Two build images lack a native dependency Harper's modules import: the glibc images
// are older than rocksdb-js's prebuilt binary, and argon2 has no darwin-x64 build. There the group is
// skipped and says why; any other failure to load fails the tests.
// unitTests/resources/recordFilterHeader.test.js compares the constants wherever the unit suite runs.
const HARPER_MODULES = ['RecordEncoder.ts', 'Table.ts', 'auditStore.ts'];
async function missingNativeDependency(): Promise<string | false> {
	try {
		for (const file of HARPER_MODULES) await import(new URL(file, RECORD_ENCODER).href);
		return false;
	} catch (error) {
		const message = String((error as Error)?.message);
		const target = currentTarget();
		const known =
			(target.endsWith('-glibc') && /GLIBC(XX)?_.* not found.*rocksdb-js/s.test(message)) ||
			(target === 'darwin-x64' && /No native build was found.*argon2/s.test(message));
		if (!known) throw error;
		return `a native dependency of Harper does not load on this image: ${message.split('\n')[0]}`;
	}
}
const cannotLoadHarper = !existsSync(fileURLToPath(RECORD_ENCODER))
	? 'this copy has no resources/'
	: currentTarget().endsWith('-musl')
		? 'Harper does not run on musl'
		: await missingNativeDependency();

describe('record filter deadline for rows RecordEncoder writes', { skip: cannotLoadHarper }, () => {
	const load = (file: string) => import(new URL(file, RECORD_ENCODER).href);
	type Encoded = { row: Buffer; fields: Record<string, unknown> };

	async function encodeRows(): Promise<Encoded[]> {
		const recordEncoder = await load('RecordEncoder.ts');
		const { RecordEncoder, setNextEncoding } = recordEncoder;
		const encoder = new RecordEncoder({ useRecords: false, randomAccessStructure: false });
		encoder.isRocksDB = true;
		const refs = {
			additionalAuditRefs: [{ version: VERSION - 1, nodeId: 2 }],
			receivedIdentityRefs: [{ version: VERSION - 2, nodeId: 4 }],
			copiedDeleteBoundary: { version: VERSION - 3, nodeId: 5 },
		};
		const rows: Encoded[] = [];
		for (let combination = 0; combination < 64; combination++) {
			const fields = {
				expiresAt: combination & 1 ? EXPIRES_AT : undefined,
				residencyId: combination & 2 ? 9 : undefined,
				residencySlot: combination & 4 ? 0 : undefined,
				nodeId: combination & 8 ? 3 : undefined,
				refs: combination & 16 ? refs : undefined,
				record: combination & 32 ? null : { id: combination, name: 'record' },
			};
			let flags = recordEncoder.FULL_WRITE_HEAD;
			if (fields.expiresAt !== undefined) flags |= recordEncoder.HAS_EXPIRATION;
			if (fields.residencyId !== undefined) flags |= recordEncoder.HAS_RESIDENCY_ID;
			if (fields.residencySlot !== undefined) flags |= recordEncoder.HAS_RESIDENCY_SLOT;
			if (fields.nodeId !== undefined) flags |= recordEncoder.HAS_NODE_ID;
			setNextEncoding(
				VERSION,
				flags,
				fields.expiresAt ?? -1,
				fields.nodeId ?? -1,
				fields.residencyId ?? 0,
				fields.residencySlot,
				undefined,
				fields.refs
			);
			rows.push({ row: Buffer.from(encoder.encode(fields.record)), fields });
		}
		return rows;
	}

	it('is compiled with the header constants Harper writes', async () => {
		const sources = [await load('RecordEncoder.ts'), await load('Table.ts'), await load('auditStore.ts')];
		const local = new Set([
			'VERSION_LEADING_BYTE',
			'SYMBOL_KEY_LEADING_BYTE',
			'REMOVABLE_FLAGS',
			'EARLIEST_REMOVABLE_VERSION',
			'VERSION_CLOCK_ALLOWANCE_MS',
		]);
		for (const [name, value] of Object.entries(recordHeader)) {
			if (local.has(name)) continue;
			const source = sources.find((module) => typeof module[name] === 'number');
			assert.ok(source, `${name} is no longer exported`);
			assert.strictEqual(value, source[name], name);
		}
		assert.throws(() => {
			(recordHeader as Record<string, number>).REMOVABLE_FLAGS = 0xffffff;
		}, TypeError);
		const version = Buffer.alloc(8);
		version.writeDoubleBE(Date.now());
		assert.strictEqual(version[0], recordHeader.VERSION_LEADING_BYTE);
		const { writeKey } = await import('ordered-binary');
		const key = Buffer.alloc(32);
		for (const symbolKey of [Symbol.for('id_allocation'), [Symbol.for('structures'), 'name']]) {
			writeKey(symbolKey, key, 0);
			assert.strictEqual(key[0], recordHeader.SYMBOL_KEY_LEADING_BYTE);
		}
		for (const recordKey of ['\u0002', '', 'id', 0, -1, 2, true, null, ['\u0002', 1]]) {
			writeKey(recordKey, key, 0);
			assert.notStrictEqual(key[0], recordHeader.SYMBOL_KEY_LEADING_BYTE, JSON.stringify(recordKey));
		}
	});

	it('matches the expiry and the deletion the encoder wrote, whatever else the header carries', async () => {
		const rows = await encodeRows();
		assert.strictEqual(new Set(rows.map(({ row }) => row.toString('hex'))).size, 64);
		for (const { row, fields } of rows) {
			const label = JSON.stringify(fields);
			const deleted = fields.record === null;
			assert.strictEqual(Boolean(row.readUInt32BE(8) & recordHeader.NULL_RECORD), deleted, label);
			const kept = fields.refs !== undefined;
			const expiry = kept || fields.expiresAt === undefined ? Infinity : EXPIRY_DEADLINE;
			const retention = kept ? Infinity : RETENTION_DEADLINE;
			assert.strictEqual(deadline(both, row), deleted ? retention : expiry, label);
			assert.strictEqual(deadline(tombstoneOnly, row), deleted ? retention : Infinity, label);
			assert.strictEqual(deadline(expirationOnly, row), deleted ? Infinity : expiry, label);
			if (deleted) {
				const unmarked = Buffer.from(row);
				unmarked.writeUInt32BE(row.readUInt32BE(8) & ~recordHeader.NULL_RECORD, 8);
				assert.strictEqual(deadline(tombstoneOnly, unmarked), retention, label);
				assert.strictEqual(deadline(expirationOnly, unmarked), Infinity, label);
			}
		}
	});

	it('keeps the rows Harper has to clean up itself', async () => {
		const recordEncoder = await load('RecordEncoder.ts');
		const { INVALIDATED, REPLICA, EVICTED } = await load('Table.ts');
		const { HAS_BLOBS } = await load('auditStore.ts');
		const encoder = new recordEncoder.RecordEncoder({ useRecords: false, randomAccessStructure: false });
		encoder.isRocksDB = true;
		const encode = (flags: number, record: unknown, replicaDeadline?: number) => {
			recordEncoder.setNextEncoding(
				VERSION,
				flags | recordEncoder.HAS_EXPIRATION,
				EXPIRES_AT,
				-1,
				0,
				undefined,
				replicaDeadline
			);
			return Buffer.from(encoder.encode(record));
		};
		assert.strictEqual(deadline(both, encode(0, { id: 1 })), EXPIRY_DEADLINE);
		assert.strictEqual(deadline(both, encode(0, null)), RETENTION_DEADLINE);
		for (const flags of [INVALIDATED, REPLICA, EVICTED, HAS_BLOBS, REPLICA | recordEncoder.HAS_REPLICA_DEADLINE]) {
			const replicaDeadline = flags & recordEncoder.HAS_REPLICA_DEADLINE ? VERSION : undefined;
			assert.strictEqual(deadline(both, encode(flags, { id: 1 }, replicaDeadline)), Infinity, String(flags));
			assert.strictEqual(deadline(both, encode(flags, null, replicaDeadline)), Infinity, String(flags));
		}
	});
});

describe('record filter identity and rule changes', () => {
	const WORKER = new URL('fixtures/compaction-worker.mts', import.meta.url);

	function inWorker(store: string, rules?: RecordFilterRules, stop = false): Promise<bigint> {
		return new Promise((resolve, reject) => {
			const worker = new Worker(WORKER, { workerData: { database: DATABASE, store, rules, stop } });
			let address: bigint | undefined;
			worker.once('message', (message) => (address = message));
			worker.once('error', reject);
			worker.once('exit', (code) => {
				if (code !== 0) reject(new Error(`The worker exited with code ${code}`));
				else if (address === undefined) reject(new Error('The worker sent no address'));
				else resolve(address);
			});
		});
	}

	it('gives one store one address and every other store or database another', () => {
		const filter = createRecordFilter(DATABASE, 'identity');
		const address = recordFilterAddress(filter);
		assert.strictEqual(typeof address, 'bigint');
		assert.notStrictEqual(address, 0n);
		assert.strictEqual(recordFilterAddress(createRecordFilter(DATABASE, 'identity')), address);
		setRecordFilterRules(filter, { tombstone: { retentionMs: RETENTION } });
		assert.strictEqual(recordFilterAddress(createRecordFilter(DATABASE, 'identity')), address);
		const addresses = [
			filter,
			createRecordFilter(DATABASE, 'identity/'),
			createRecordFilter(DATABASE, ''),
			createRecordFilter(`${DATABASE}/`, 'identity'),
			createRecordFilter(`${DATABASE}identity`, ''),
		].map(recordFilterAddress);
		assert.strictEqual(new Set(addresses).size, addresses.length);
	});

	it('removes nothing until a rule is set, and replaces the tombstone rule each time', () => {
		const filter = createRecordFilter(DATABASE, 'unset');
		assert.deepStrictEqual(recordFilterState(filter), { expirationStopped: false, lowestGraceMs: Infinity });
		assert.strictEqual(deadline(filter, expired()), Infinity);
		assert.strictEqual(deadline(filter, tombstone()), Infinity);
		setRecordFilterRules(filter, { expiration: { graceMs: GRACE }, tombstone: { retentionMs: RETENTION } });
		assert.strictEqual(deadline(filter, expired()), EXPIRY_DEADLINE);
		assert.strictEqual(deadline(filter, tombstone()), RETENTION_DEADLINE);
		setRecordFilterRules(filter, { tombstone: { retentionMs: RETENTION + 1 } });
		assert.strictEqual(deadline(filter, tombstone()), VERSION + RETENTION + 1);
		setRecordFilterRules(filter, { expiration: undefined });
		assert.strictEqual(deadline(filter, tombstone()), Infinity);
	});

	it('only ever raises the grace, so a thread with an older eviction time cannot shorten it', () => {
		const filter = filterWith({ expiration: { graceMs: GRACE } });
		setRecordFilterRules(filter, { expiration: { graceMs: GRACE * 2 } });
		assert.strictEqual(deadline(filter, expired()), EXPIRES_AT + GRACE * 2);
		setRecordFilterRules(filter, { expiration: { graceMs: 1 } });
		assert.strictEqual(deadline(filter, expired()), EXPIRES_AT + GRACE * 2);
		setRecordFilterRules(filter, {});
		assert.strictEqual(deadline(filter, expired()), EXPIRES_AT + GRACE * 2);
		assert.deepStrictEqual(recordFilterState(filter), {
			expirationStopped: false,
			lowestGraceMs: GRACE,
			expiration: { graceMs: GRACE * 2 },
		});
	});

	it('turns expiration off for every store of a database on reset, and for no other database', () => {
		const database = `${DATABASE}/reset`;
		const first = createRecordFilter(database, 'a');
		const second = createRecordFilter(database, 'b');
		const stopped = createRecordFilter(database, 'c');
		const elsewhere = createRecordFilter(`${database}-other`, 'a');
		for (const filter of [first, second, stopped, elsewhere]) {
			setRecordFilterRules(filter, { expiration: { graceMs: GRACE }, tombstone: { retentionMs: RETENTION } });
		}
		stopRecordFilterExpiration(stopped);
		resetRecordFilterExpiration(database);
		for (const filter of [first, second]) {
			assert.strictEqual(deadline(filter, expired()), Infinity);
			assert.strictEqual(deadline(filter, tombstone()), RETENTION_DEADLINE);
			assert.deepStrictEqual(recordFilterState(filter), {
				expirationStopped: false,
				lowestGraceMs: GRACE,
				tombstone: { retentionMs: RETENTION },
			});
		}
		assert.strictEqual(recordFilterState(stopped).expirationStopped, true);
		assert.strictEqual(deadline(elsewhere, expired()), EXPIRY_DEADLINE);
		setRecordFilterRules(first, { expiration: { graceMs: 1 } });
		assert.strictEqual(deadline(first, expired()), EXPIRES_AT + 1);
		assert.strictEqual(recordFilterState(first).lowestGraceMs, 1);
		assert.throws(() => resetRecordFilterExpiration('' as string), /database path must be a string/);
	});

	it('keeps the expiration rule off once stopped, whatever is set afterwards', () => {
		const filter = filterWith({ expiration: { graceMs: GRACE }, tombstone: { retentionMs: RETENTION } });
		stopRecordFilterExpiration(filter);
		assert.strictEqual(deadline(filter, expired()), Infinity);
		assert.strictEqual(deadline(filter, tombstone()), RETENTION_DEADLINE);
		setRecordFilterRules(filter, { expiration: { graceMs: 0 }, tombstone: { retentionMs: RETENTION } });
		assert.strictEqual(deadline(filter, expired()), Infinity);
		assert.deepStrictEqual(recordFilterState(filter), {
			expirationStopped: true,
			lowestGraceMs: GRACE,
			tombstone: { retentionMs: RETENTION },
		});
		stopRecordFilterExpiration(filter);
		assert.strictEqual(recordFilterState(filter).expirationStopped, true);
	});

	it('gives every thread the same filter for a store, rules included', async () => {
		const seenFirstHere = filterWith({ expiration: { graceMs: GRACE } });
		const store = `store-${stores - 1}`;
		assert.strictEqual(await inWorker(store), recordFilterAddress(seenFirstHere));
		await inWorker(store, { expiration: { graceMs: GRACE + 1 }, tombstone: { retentionMs: 123_456 } });
		assert.strictEqual(deadline(seenFirstHere, expired()), EXPIRES_AT + GRACE + 1);
		assert.strictEqual(deadline(seenFirstHere, tombstone()), VERSION + 123_456);
		await inWorker(store, undefined, true);
		assert.strictEqual(deadline(seenFirstHere, expired()), Infinity);

		const [first, second] = await Promise.all([inWorker('first-seen-in-worker'), inWorker('first-seen-in-worker')]);
		assert.strictEqual(second, first);
		assert.strictEqual(recordFilterAddress(createRecordFilter(DATABASE, 'first-seen-in-worker')), first);
	});
});
