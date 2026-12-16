import { currentTarget } from '../lib/addon.ts';
import {
	createRecordFilter,
	recordFilterAddress,
	recordHeader as recordHeaderConstants,
	wouldRemoveRecord,
	type RecordFilter,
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

const expirationOnly = createRecordFilter({ expiration: { graceMs: GRACE } });
const tombstoneOnly = createRecordFilter({ tombstone: { retentionMs: RETENTION } });
const both = createRecordFilter({ expiration: { graceMs: GRACE }, tombstone: { retentionMs: RETENTION } });
const AFTER_GRACE = EXPIRES_AT + GRACE + 1;
const AFTER_RETENTION = VERSION + RETENTION + 1;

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
const removes = (filter: RecordFilter, value: Uint8Array, cutoffMs: number) =>
	wouldRemoveRecord(filter, KEY, value, cutoffMs);

describe('record filter rules', () => {
	it('refuses anything but finite durations of 0 or more', () => {
		for (const duration of [-1, NaN, Infinity, -Infinity, '5', null, undefined, 5n, {}]) {
			assert.throws(
				() => createRecordFilter({ expiration: { graceMs: duration as number } }),
				/expiration\.graceMs must/
			);
			assert.throws(
				() => createRecordFilter({ tombstone: { retentionMs: duration as number } }),
				/tombstone\.retentionMs must/
			);
		}
		assert.throws(() => createRecordFilter({ expiration: {} as { graceMs: number } }), /expiration\.graceMs must/);
	});

	it('refuses unknown rules and options, hidden and inherited ones included', () => {
		assert.throws(() => createRecordFilter({ expiry: { graceMs: 0 } } as object), /Unknown record filter rule expiry/);
		assert.throws(
			() => createRecordFilter({ tombstone: { retentionMs: 0, graceMs: 0 } } as object),
			/Unknown tombstone rule option graceMs/
		);
		assert.throws(
			() => createRecordFilter({ expiration: { graceMs: 0, excludeFlags: 1 } } as object),
			/Unknown expiration rule option excludeFlags/
		);
		const hidden = Object.defineProperty({ tombstone: { retentionMs: 0 } }, 'expiraton', { value: { graceMs: 0 } });
		assert.throws(() => createRecordFilter(hidden), /Unknown record filter rule expiraton/);
		assert.throws(
			() => createRecordFilter({ [Symbol('expiration')]: { graceMs: 0 }, tombstone: { retentionMs: 0 } } as object),
			/Unknown record filter rule Symbol\(expiration\)/
		);
		const inherited = Object.assign(Object.create({ expiration: { graceMs: 0 } }), { tombstone: { retentionMs: 0 } });
		assert.throws(() => createRecordFilter(inherited), /expiration must be an own property/);
		let read = false;
		const inheritedOption = {
			expiration: Object.create({
				get graceMs() {
					read = true;
					return 0;
				},
			}),
		};
		assert.throws(() => createRecordFilter(inheritedOption), /graceMs must be an own property/);
		assert.strictEqual(read, false);
	});

	it('refuses rules that are not objects, and a filter with no rule', () => {
		for (const rules of [null, undefined, 5, 'rules', []]) {
			assert.throws(() => createRecordFilter(rules as object), /Record filter rules must be an object/);
		}
		for (const rule of [null, 5, [], 'x']) {
			assert.throws(() => createRecordFilter({ expiration: rule } as object), /expiration rule must be an object/);
		}
		assert.throws(() => createRecordFilter({}), /needs an expiration or a tombstone rule/);
		assert.throws(
			() => createRecordFilter({ expiration: undefined, tombstone: undefined }),
			/needs an expiration or a tombstone rule/
		);
	});

	it('reads a rule given as undefined as a rule left out', () => {
		assert.strictEqual(
			recordFilterAddress(createRecordFilter({ expiration: undefined, tombstone: { retentionMs: RETENTION } })),
			recordFilterAddress(tombstoneOnly)
		);
	});

	it('refuses a value that is not a record filter', () => {
		for (const value of [{}, null, undefined, 5, 'filter', Buffer.alloc(32)]) {
			assert.throws(() => recordFilterAddress(value as unknown as RecordFilter), /Expected a record filter/);
			assert.throws(
				() => removes(value as unknown as RecordFilter, expired(), AFTER_GRACE),
				/Expected a record filter/
			);
		}
		assert.throws(() => wouldRemoveRecord(both, 'key' as unknown as Uint8Array, expired(), AFTER_GRACE), /key must be/);
		assert.throws(() => wouldRemoveRecord(both, KEY, new Uint16Array(16) as unknown as Uint8Array, 1), /value must be/);
		assert.throws(() => wouldRemoveRecord(both, KEY, expired(), '1' as unknown as number), /cutoff must be/);
		const shared = new Uint8Array(new SharedArrayBuffer(32));
		assert.throws(() => wouldRemoveRecord(both, shared, expired(), AFTER_GRACE), /key must be .* not shared/);
		assert.throws(() => wouldRemoveRecord(both, KEY, shared, AFTER_GRACE), /value must be .* not shared/);
	});
});

describe('record filter decision', () => {
	it('removes an expired record only once its grace has passed', () => {
		assert.strictEqual(removes(expirationOnly, expired(), EXPIRES_AT - 1), false);
		assert.strictEqual(removes(expirationOnly, expired(), EXPIRES_AT + GRACE), false);
		assert.strictEqual(removes(expirationOnly, expired(), AFTER_GRACE), true);
		assert.strictEqual(removes(both, expired(), AFTER_GRACE), true);
		assert.strictEqual(removes(createRecordFilter({ expiration: { graceMs: 0 } }), expired(), EXPIRES_AT + 1), true);
	});

	it('keeps a record with no expiry, and every record when the expiration rule is off', () => {
		assert.strictEqual(removes(both, row(), Number.MAX_VALUE), false);
		assert.strictEqual(removes(tombstoneOnly, expired(), Number.MAX_VALUE), false);
	});

	it('removes a deleted record only once its retention has passed', () => {
		assert.strictEqual(removes(tombstoneOnly, tombstone(), VERSION + RETENTION), false);
		assert.strictEqual(removes(tombstoneOnly, tombstone(), AFTER_RETENTION), true);
		assert.strictEqual(removes(both, tombstone(), AFTER_RETENTION), true);
		assert.strictEqual(removes(expirationOnly, tombstone(), Number.MAX_VALUE), false);
	});

	it('never lets an expiry end a deleted record before its retention', () => {
		const expiredTombstone = tombstone({ expiresAt: VERSION + 1 });
		assert.strictEqual(removes(both, expiredTombstone, VERSION + RETENTION), false);
		assert.strictEqual(removes(expirationOnly, expiredTombstone, Number.MAX_VALUE), false);
		assert.strictEqual(removes(both, expiredTombstone, AFTER_RETENTION), true);
	});

	it('reads a deleted record written before NULL_RECORD existed by its body', () => {
		const unmarked = row({ body: NIL, nodeId: 3 });
		assert.strictEqual(removes(tombstoneOnly, unmarked, AFTER_RETENTION), true);
		assert.strictEqual(removes(tombstoneOnly, unmarked, VERSION + RETENTION), false);
		const unmarkedExpired = row({ body: NIL, expiresAt: VERSION + 1 });
		assert.strictEqual(removes(expirationOnly, unmarkedExpired, Number.MAX_VALUE), false);
		assert.strictEqual(removes(both, unmarkedExpired, VERSION + RETENTION), false);
	});

	it('keeps a row whose NULL_RECORD flag and body disagree', () => {
		const marked = expired({ flags: recordHeader.NULL_RECORD });
		assert.strictEqual(removes(both, marked, Number.MAX_VALUE), false);
		const trailing = tombstone({ body: Buffer.from([recordHeader.MSGPACK_NIL, 0]) });
		assert.strictEqual(removes(both, trailing, Number.MAX_VALUE), false);
	});

	it('keeps a row whose body is a null with more after it, marked or not', () => {
		const unmarked = expired({ body: Buffer.from([recordHeader.MSGPACK_NIL, 0]) });
		assert.strictEqual(removes(both, unmarked, Number.MAX_VALUE), false);
		assert.strictEqual(removes(expirationOnly, unmarked, Number.MAX_VALUE), false);
	});

	it("keeps Harper's own rows in a table's store, whose keys are symbols", () => {
		const symbolKey = Buffer.from([recordHeader.SYMBOL_KEY_LEADING_BYTE, 0x69, 0x64]);
		const binaryKey = Buffer.from([recordHeader.SYMBOL_KEY_LEADING_BYTE, 0xff]);
		for (const key of [symbolKey, binaryKey, Buffer.alloc(0)]) {
			assert.strictEqual(wouldRemoveRecord(both, key, expired(), Number.MAX_VALUE), false);
			assert.strictEqual(wouldRemoveRecord(both, key, tombstone(), Number.MAX_VALUE), false);
		}
		assert.strictEqual(wouldRemoveRecord(both, Buffer.from([0x1b, 2, 0x61]), expired(), Number.MAX_VALUE), true);
	});

	it('walks no further than a deleted record can reach when only those are removable', () => {
		const refs = { refs: 19, expiresAt: EXPIRES_AT };
		assert.strictEqual(removes(tombstoneOnly, tombstone(refs), AFTER_RETENTION), true);
		assert.strictEqual(removes(tombstoneOnly, expired({ body: Buffer.alloc(300, 0x81) }), Number.MAX_VALUE), false);
		assert.strictEqual(removes(both, row({ body: Buffer.alloc(300, 0x81) }), Number.MAX_VALUE), false);
	});

	it('removes a row carrying only flags whose removal leaves nothing behind', () => {
		const payloads: Row = { residencyId: 7, residencySlot: 0, nodeId: 3, refs: 3 };
		const informational = recordHeader.LOCAL_ONLY | recordHeader.VERSION_REUSED | recordHeader.FULL_WRITE_HEAD;
		assert.strictEqual(removes(both, expired({ ...payloads, flags: informational }), AFTER_GRACE), true);
		assert.strictEqual(
			removes(both, tombstone({ ...payloads, flags: informational | recordHeader.NULL_RECORD }), AFTER_RETENTION),
			true
		);
		const seen =
			informational |
			recordHeader.NULL_RECORD |
			recordHeader.HAS_EXPIRATION |
			recordHeader.HAS_RESIDENCY_ID |
			recordHeader.HAS_RESIDENCY_SLOT |
			recordHeader.HAS_NODE_ID |
			recordHeader.HAS_ADDITIONAL_AUDIT_REFS;
		assert.strictEqual(seen, recordHeader.REMOVABLE_FLAGS);
	});

	it('keeps a row carrying any other flag, assigned or not', () => {
		const kept = FLAG_BITS.filter((flag) => !(flag & recordHeader.REMOVABLE_FLAGS));
		for (const name of ['INVALIDATED', 'REPLICA', 'EVICTED', 'HAS_STRUCTURE_UPDATE', 'HAS_BLOBS']) {
			assert.ok(kept.includes(recordHeader[name]), name);
		}
		assert.strictEqual(kept.length, 24 - 9);
		for (const flag of kept) {
			if (flag === recordHeader.HAS_REPLICA_DEADLINE) continue;
			assert.strictEqual(removes(both, expired({ flags: flag }), Number.MAX_VALUE), false, `0x${flag.toString(16)}`);
			assert.strictEqual(
				removes(both, tombstone({ flags: flag | recordHeader.NULL_RECORD }), Number.MAX_VALUE),
				false,
				`0x${flag.toString(16)}`
			);
		}
		const replica = { flags: recordHeader.REPLICA, replicaDeadline: VERSION };
		assert.strictEqual(removes(both, expired(replica), Number.MAX_VALUE), false);
		assert.strictEqual(removes(both, expired({ replicaDeadline: VERSION }), Number.MAX_VALUE), false);
	});

	it('keeps a value that does not begin with a current version and the tag', () => {
		for (const fields of [
			{ leadingByte: 0x41 },
			{ leadingByte: 0x02 },
			{ leadingByte: 0xc2 },
			{ tag: 0x0f },
			{ tag: 0 },
		]) {
			assert.strictEqual(removes(both, expired(fields), Number.MAX_VALUE), false);
			assert.strictEqual(removes(both, tombstone(fields), Number.MAX_VALUE), false);
		}
		// what a store with no header writes: a MessagePack map, a structured record, plain text
		for (const value of [BODY, Buffer.from([0x25, ...Buffer.alloc(40, 0x0e)]), Buffer.from('B'.repeat(40))]) {
			assert.strictEqual(removes(both, value, Number.MAX_VALUE), false);
		}
	});

	it('cannot tell a headerless value that spells a header from a row', () => {
		const structured = Buffer.from([0x42, 0, 0, 0, 0, 0, 0, 0, 0x0e, 0x08, 0, 0, 0xc0]);
		assert.strictEqual(removes(tombstoneOnly, structured, AFTER_RETENTION), true);
	});

	it('keeps a row whose expiry is not a time, and takes the epoch itself as one', () => {
		for (const expiresAt of [-1, -Number.MIN_VALUE, NaN, Infinity, -Infinity]) {
			assert.strictEqual(removes(both, expired({ expiresAt }), Number.MAX_VALUE), false, String(expiresAt));
		}
		const immediately = createRecordFilter({ expiration: { graceMs: 0 } });
		for (const expiresAt of [0, -0]) {
			assert.strictEqual(removes(immediately, expired({ expiresAt }), 1), true, String(expiresAt));
			assert.strictEqual(removes(immediately, expired({ expiresAt }), 0), false, String(expiresAt));
		}
	});

	it('keeps every row when the cutoff is not finite', () => {
		for (const cutoffMs of [NaN, Infinity, -Infinity]) {
			assert.strictEqual(removes(both, expired(), cutoffMs), false);
			assert.strictEqual(removes(both, tombstone(), cutoffMs), false);
		}
		assert.strictEqual(removes(both, expired(), 0), false);
		assert.strictEqual(removes(both, tombstone(), -1), false);
	});

	it('keeps a header that is cut short, has no body, or runs past its value', () => {
		const bare = expired({ body: Buffer.alloc(0) });
		assert.strictEqual(bare.length, 20);
		for (let length = 0; length <= bare.length; length++) {
			assert.strictEqual(removes(both, bare.subarray(0, length), Number.MAX_VALUE), false, `expired, ${length} bytes`);
		}
		const full = tombstone({ expiresAt: VERSION, residencyId: 7, residencySlot: 2, nodeId: 3, refs: 2 });
		assert.strictEqual(removes(both, full, Number.MAX_VALUE), true);
		for (let length = 0; length < full.length; length++) {
			assert.strictEqual(removes(both, full.subarray(0, length), Number.MAX_VALUE), false, `deleted, ${length} bytes`);
		}
		assert.strictEqual(removes(both, new Uint8Array(0), Number.MAX_VALUE), false);
	});

	it('keeps a reference list that is empty or claims more than the value holds', () => {
		assert.strictEqual(removes(both, expired({ refs: 0 }), Number.MAX_VALUE), false);
		assert.strictEqual(removes(both, tombstone({ refs: 0 }), Number.MAX_VALUE), false);
		assert.strictEqual(removes(both, expired({ refs: 1, refCount: 2 }), Number.MAX_VALUE), false);
		assert.strictEqual(removes(both, expired({ refs: 2, refCount: 255 }), Number.MAX_VALUE), false);
	});

	it('keeps a header longer than the encoder can reserve', () => {
		const longest = expired({ refs: 19 });
		assert.strictEqual(longest.length - BODY.length, 249);
		assert.strictEqual(removes(both, longest, Number.MAX_VALUE), true);
		assert.strictEqual(removes(both, expired({ refs: 20 }), Number.MAX_VALUE), false);
	});

	it('decides on a view into a larger buffer', () => {
		const padded = Buffer.concat([Buffer.alloc(7, 0xff), tombstone(), Buffer.alloc(9, 0xff)]);
		assert.strictEqual(removes(both, padded.subarray(7, 7 + 13), AFTER_RETENTION), true);
		assert.strictEqual(removes(both, new Uint8Array(padded.buffer, padded.byteOffset + 7, 14), AFTER_RETENTION), false);
	});
});

const RECORD_ENCODER = new URL('../../resources/RecordEncoder.ts', import.meta.url);
// AddressSanitizer runs the tests on a copy of native/ without Harper's sources, and Harper itself does
// not run on musl; every other target must load the encoder.
const cannotLoadHarper = !existsSync(fileURLToPath(RECORD_ENCODER))
	? 'this copy has no resources/'
	: currentTarget().endsWith('-musl')
		? 'Harper does not run on musl'
		: false;

describe('record filter decision on rows RecordEncoder writes', { skip: cannotLoadHarper }, () => {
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
		const local = new Set(['VERSION_LEADING_BYTE', 'SYMBOL_KEY_LEADING_BYTE', 'MAX_HEADER_SIZE', 'REMOVABLE_FLAGS']);
		for (const [name, value] of Object.entries(recordHeader)) {
			if (local.has(name)) continue;
			const source = sources.find((module) => typeof module[name] === 'number');
			assert.ok(source, `${name} is no longer exported`);
			assert.strictEqual(value, source[name], name);
		}
		assert.strictEqual(recordHeader.MAX_HEADER_SIZE, sources[0].MAX_RESERVED_START_SPACE);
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
			assert.strictEqual(removes(both, row, AFTER_RETENTION), deleted || fields.expiresAt !== undefined, label);
			assert.strictEqual(removes(tombstoneOnly, row, AFTER_RETENTION), deleted, label);
			assert.strictEqual(removes(tombstoneOnly, row, VERSION + RETENTION), false, label);
			assert.strictEqual(removes(expirationOnly, row, AFTER_GRACE), !deleted && fields.expiresAt !== undefined, label);
			assert.strictEqual(removes(expirationOnly, row, EXPIRES_AT + GRACE), false, label);
			if (deleted) {
				const unmarked = Buffer.from(row);
				unmarked.writeUInt32BE(row.readUInt32BE(8) & ~recordHeader.NULL_RECORD, 8);
				assert.strictEqual(removes(tombstoneOnly, unmarked, AFTER_RETENTION), true, label);
				assert.strictEqual(removes(expirationOnly, unmarked, Number.MAX_VALUE), false, label);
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
		assert.strictEqual(removes(both, encode(0, { id: 1 }), AFTER_GRACE), true);
		assert.strictEqual(removes(both, encode(0, null), AFTER_RETENTION), true);
		for (const flags of [INVALIDATED, REPLICA, EVICTED, HAS_BLOBS, REPLICA | recordEncoder.HAS_REPLICA_DEADLINE]) {
			const deadline = flags & recordEncoder.HAS_REPLICA_DEADLINE ? VERSION : undefined;
			assert.strictEqual(removes(both, encode(flags, { id: 1 }, deadline), Number.MAX_VALUE), false, String(flags));
			assert.strictEqual(removes(both, encode(flags, null, deadline), Number.MAX_VALUE), false, String(flags));
		}
	});
});

describe('record filter interning', () => {
	const WORKER = new URL('fixtures/compaction-worker.mts', import.meta.url);

	function addressesFromWorker(rules: object[]): Promise<bigint[]> {
		return new Promise((resolve, reject) => {
			const worker = new Worker(WORKER, { workerData: rules });
			let addresses: bigint[] | undefined;
			worker.once('message', (message) => (addresses = message));
			worker.once('error', reject);
			worker.once('exit', (code) => {
				if (code !== 0) reject(new Error(`The worker exited with code ${code}`));
				else if (!addresses) reject(new Error('The worker sent no addresses'));
				else resolve(addresses);
			});
		});
	}

	it('gives equal rules one address and different rules different ones', () => {
		const address = recordFilterAddress(both);
		assert.strictEqual(typeof address, 'bigint');
		assert.notStrictEqual(address, 0n);
		const again = createRecordFilter({ tombstone: { retentionMs: RETENTION }, expiration: { graceMs: GRACE } });
		assert.strictEqual(recordFilterAddress(again), address);
		assert.strictEqual(
			recordFilterAddress(createRecordFilter({ expiration: { graceMs: -0 } })),
			recordFilterAddress(createRecordFilter({ expiration: { graceMs: 0 } }))
		);
		const addresses = [
			both,
			expirationOnly,
			tombstoneOnly,
			createRecordFilter({ expiration: { graceMs: GRACE + 1 }, tombstone: { retentionMs: RETENTION } }),
			createRecordFilter({ expiration: { graceMs: GRACE }, tombstone: { retentionMs: RETENTION + 1 } }),
			createRecordFilter({ expiration: { graceMs: RETENTION } }),
			createRecordFilter({ tombstone: { retentionMs: GRACE } }),
		].map(recordFilterAddress);
		assert.strictEqual(new Set(addresses).size, addresses.length);
	});

	it('gives every thread the address another thread got for the same rules', async () => {
		const known = { expiration: { graceMs: GRACE }, tombstone: { retentionMs: RETENTION } };
		const firstSeenInWorker = { tombstone: { retentionMs: 123_456 } };
		const [first, second] = await Promise.all([
			addressesFromWorker([known, firstSeenInWorker]),
			addressesFromWorker([known, firstSeenInWorker]),
		]);
		assert.strictEqual(first[0], recordFilterAddress(both));
		assert.deepStrictEqual(second, first);
		const [afterExit] = await addressesFromWorker([firstSeenInWorker]);
		assert.strictEqual(afterExit, first[1]);
		const here = createRecordFilter(firstSeenInWorker);
		assert.strictEqual(recordFilterAddress(here), first[1]);
		assert.strictEqual(removes(here, tombstone(), VERSION + 123_457), true);
	});
});
