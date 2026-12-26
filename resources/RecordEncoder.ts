/**
 * This module is responsible for handling metadata encoding and decoding in database records, which is
 * used for local timestamps (that lmdb-js can assign during a transaction for guaranteed monotonic
 * assignment across threads) and can be used for storing residency information as well. This
 * patches the primary store to properly get the metadata and assign it to the entries.
 */

import { Encoder } from 'msgpackr';
import { createStructon, SOURCE_SYMBOL } from 'structon';
import {
	HAS_CURRENT_RESIDENCY_SLOT,
	HAS_PREVIOUS_RESIDENCY_SLOT,
	HAS_PREVIOUS_RESIDENCY_ID,
	HAS_CURRENT_RESIDENCY_ID,
	HAS_EXPIRATION_EXTENDED_TYPE,
	HAS_ORIGINATING_OPERATION,
	HAS_BLOBS,
	ACTION_32_BIT,
	HAS_ADDITIONAL_AUDIT_REFS as HAS_ADDITIONAL_AUDIT_REFS_AUDIT,
	LOCAL_ONLY,
	COPIED_RECORD,
} from './auditStore.ts';
import * as harperLogger from '../utility/logging/harper_logger.ts';
import { getNextMonotonicTime } from '../utility/lmdb/commonUtility.ts';
import './blob.ts';
import {
	blobsWereEncoded,
	captureBlobReclamation,
	decodeFromDatabase,
	encodeBlobsWithFilePath,
	findBlobsInObject,
	getFileId,
} from './blob.ts';
import { getThisNodeId } from './nodeIdMapping.ts';
import { recordAction } from './analytics/write.ts';
import { asBinary } from './asBinary.ts';
import { constants, RocksDatabase } from '@harperfast/rocksdb-js';
import { when } from '../utility/when.ts';
import { CONFIG_PARAMS } from '../utility/hdbTerms.ts';
import * as envMngr from '../utility/environment/environmentManager.ts';

const StructonEncoder = createStructon(Encoder) as typeof Encoder;
// Dedicated stateless msgpackr encoder for persisting the shared-structures dictionary itself.
// Encoding via `this` inside `saveStructures` (when `targetStore === this.rocksStore`) would
// re-enter the active `RecordEncoder.encode` mid-pack and mutate `lastNamedStructuresLength`
// before `transactionSync` commits, masking CAS conflicts on retry.
const structuresEncoder = new Encoder({ useRecords: false, copyBuffers: true });

// Analytics counter incremented whenever a record cannot be decoded because its shared structure is
// missing on this node (see HarperFast/harper#1163). Surfaces the otherwise-silent condition in
// monitoring; the store name is passed as the metric path.
const MISSING_STRUCTURE_METRIC = 'decode-missing-structure';

// Reaching this bound is not an error: novel shapes fall back to plain msgpackr encoding, which
// round-trips correctly but gives up random-access field reads.
export const DEFAULT_MAX_TYPED_STRUCTURES = 256;

export interface StructureCounts {
	typed: number;
	classic: number;
	typedLimit: number;
	typedEnabled: boolean;
}

// Mirrors structon's onLoadedStructures over the four durable payload shapes it accepts. The
// bare-array and cbor-x forms carry named structures only; structon keeps the encoder's own typed
// dictionary for them, and they are written by the capped fallback path (msgpackr's base save
// overwriting the combined payload, before structon's best-effort re-save). That window is by
// definition a saturated store, so reporting zero there would show an empty dictionary at the one
// moment the count matters most.
function countDurableStructures(sharedData: any, localTyped: number): { typed: number; classic: number } {
	if (!sharedData) return { typed: 0, classic: 0 };
	if (sharedData instanceof Map)
		return { typed: sharedData.get('typed')?.length ?? 0, classic: sharedData.get('named')?.length ?? 0 };
	if (Array.isArray(sharedData)) return { typed: localTyped, classic: sharedData.length };
	if (!sharedData.named && !sharedData.typed && Array.isArray(sharedData.structures))
		return { typed: localTyped, classic: sharedData.structures.length };
	return { typed: sharedData.typed?.length ?? 0, classic: sharedData.named?.length ?? 0 };
}

// Terminal error messages msgpackr/structon throw when a record references a shared structure that
// is not in this node's structures buffer. Both the typed (random-access) path (structon's
// readStruct) and the classic path (msgpackr's createSecondByteReader) reload the structures from
// durable storage and retry before throwing, so reaching one of these means the structure is
// genuinely absent on this node — not merely stale in memory. Matched by message prefix because
// neither dependency throws a typed error.
const MISSING_TYPED_STRUCTURE_PREFIX = 'Could not find typed structure ';
const MISSING_CLASSIC_STRUCTURE_PREFIX = 'Record id is not defined for ';

export function isMissingStructureError(error: any): boolean {
	const message = error?.message;
	return (
		typeof message === 'string' &&
		(message.startsWith(MISSING_TYPED_STRUCTURE_PREFIX) || message.startsWith(MISSING_CLASSIC_STRUCTURE_PREFIX))
	);
}
export type Entry = {
	key: any;
	value: any;
	version: number;
	localTime: number;
	expiresAt: number;
	replicaDeadline?: number;
	metadataFlags: number;
	nodeId: number;
	residencyId: number;
	residencySlot?: number;
	size: number;
	deref?: () => any;
	[METADATA]?: any;
	/** Log keys: the record's audit head when its version is not its key, and out-of-order branch heads. */
	additionalAuditRefs?: Array<{ version: number; nodeId: number }>;
	/** What a re-delivery of a write carries when that is not its log key; addresses no entry. */
	receivedIdentityRefs?: Array<{ version: number; nodeId: number }>;
	/**
	 * A delete a copied-delete tombstone has no audit entry for, or a native delete a record-less write landed on:
	 * every write it precedes loses (Table.ts `precedesDeleteBoundary`), except a publish, which keeps the row's
	 * value. Kept by later writes until an audited put or delete above it, whose own entry ends the walk. A stamp
	 * onto a newer head keeps the head's version, so another worker's cache can still vouch for the entry without
	 * it: a write must read its base uncached.
	 */
	copiedDeleteBoundary?: { version: number; nodeId: number };
};

// these are matched by lmdb-js for timestamp replacement. the first byte here is used to xor with the first byte of the date as a double so that it ends up less than 32 for easier identification (otherwise dates start with 66)
export const TIMESTAMP_PLACEHOLDER = new Uint8Array([1, 1, 1, 1, 4, 0x40, 0, 0]);
// the first byte here indicates that we use the last timestamp
export const LAST_TIMESTAMP_PLACEHOLDER = new Uint8Array([1, 1, 1, 1, 1, 0, 0, 0]);
// Never write this into an audit entry value: the substitution resolves to 2.0 when no previous time
// was recorded, and the audit format reads a leading byte other than 0x42 as "no field here". See harper#2247.
export const PREVIOUS_TIMESTAMP_PLACEHOLDER = new Uint8Array([1, 1, 1, 1, 3, 0x40, 0, 0]);
export const NEW_TIMESTAMP_PLACEHOLDER = new Uint8Array([1, 1, 1, 1, 0, 0x40, 0, 0]);
export const LOCAL_TIMESTAMP = Symbol('local-timestamp');
export const METADATA = Symbol('metadata');
export const ENTRY = Symbol('entry');
const TIMESTAMP_HOLDER = new Uint8Array(8);
const TIMESTAMP_VIEW = new DataView(TIMESTAMP_HOLDER.buffer, 0, 8);
export const NO_TIMESTAMP = 0;
export const TIMESTAMP_ASSIGN_NEW = 0;
export const TIMESTAMP_ASSIGN_LAST = 1;
export const TIMESTAMP_ASSIGN_PREVIOUS = 3;
export const TIMESTAMP_RECORD_PREVIOUS = 4;
export const HAS_EXPIRATION = 16;
export const HAS_RESIDENCY_ID = 32;
export const HAS_RESIDENCY_SLOT = 0x200;
export const HAS_NODE_ID = 64;
export const PENDING_LOCAL_TIME = 1;
export const HAS_STRUCTURE_UPDATE = 0x100;
export const HAS_ADDITIONAL_AUDIT_REFS = 0x80;
// Marks a persisted ref as a received identity rather than a log key, in its node-id word. Node ids are
// small mapping indexes (nodeIdMapping.ts), so the bit is never part of one. Released builds before it
// wrote log keys only.
export const RECEIVED_IDENTITY_REF = 0x80000000;
// Marks the persisted ref that is the record's copied-delete boundary (bit 30 of its node-id word). A reader before
// it (5.3, 5.4 betas) decodes the row correctly but files the ref as a log key under node id `origin | bit 30`, which
// names no log: a walk that follows it misses and merges, an in-order write drops it, and an out-of-order write can
// copy it into an audit entry's previous refs, where it later reads as missing history. Each degrades that row to
// the behavior before boundaries existed, and only rows that held a delete under a record-less or later write carry one.
const COPIED_DELETE_REF = 0x40000000;
// A resequenced write keeps the (newer) version it merged onto (RocksDB) or a version no newer than it
// (LMDB), so one version can identify two different stored values and version equality proves nothing.
// The metadata word this is set in is the same header word the RocksDB VerificationTable reads at value
// offset 8 — ACTION_32_BIT is the tag byte its predicate requires — so the bit is what stops the native
// layer vouching for the version.
export const VERSION_REUSED = constants.VERSION_NOT_UNIQUE_FLAG;
// The bit is persisted in every resequenced record, so a rocksdb-js that moved it down onto one of
// the flags above (or up into the tag byte) would silently change what records already on disk
// mean: it must stay a single bit strictly between them.
if (
	typeof VERSION_REUSED !== 'number' ||
	(VERSION_REUSED & (VERSION_REUSED - 1)) !== 0 ||
	VERSION_REUSED < 0x10000 ||
	VERSION_REUSED > 0x800000
)
	throw new Error(
		`rocksdb-js VERSION_NOT_UNIQUE_FLAG (${VERSION_REUSED}) is not a single bit in the range Harper record metadata reserves for it — requires @harperfast/rocksdb-js >= 2.8.0`
	);
// The write at the row's version replaced the whole record (a put, or a delete's tombstone) and nothing has
// changed the body since, so no older write can (set in Table.ts). RocksDB, audited tables; clear proves
// nothing. Record-only: harper-pro's copy walk masks it from the audit flags it mirrors.
export const FULL_WRITE_HEAD = 0x40000;
// Primary rows only. createAuditEntry strips this bit when a copy sender forwards row flags.
export const HAS_REPLICA_DEADLINE = 0x200000;
const PAYLOAD_FLAGS = HAS_EXPIRATION | HAS_RESIDENCY_ID | HAS_RESIDENCY_SLOT | HAS_NODE_ID | HAS_ADDITIONAL_AUDIT_REFS;
if (VERSION_REUSED === HAS_REPLICA_DEADLINE) throw new Error('VERSION_REUSED collides with HAS_REPLICA_DEADLINE');
if (VERSION_REUSED === FULL_WRITE_HEAD)
	throw new Error(`rocksdb-js VERSION_NOT_UNIQUE_FLAG (${VERSION_REUSED}) collides with FULL_WRITE_HEAD`);
// storage-format.md, "Primary-record null marker"
export const NULL_RECORD = 0x80000;
const MSGPACK_NIL = 0xc0;
if (VERSION_REUSED === NULL_RECORD)
	throw new Error(`rocksdb-js VERSION_NOT_UNIQUE_FLAG (${VERSION_REUSED}) collides with NULL_RECORD`);
function versionIsReused(newVersion: number, existingEntry: { version?: number } | undefined): boolean {
	return existingEntry?.version != null && newVersion <= existingEntry.version;
}

// Table.ts INVALIDATED | REPLICA: a stub holds no delete
const STUB_FLAGS = 1 | 4;
const TRACKED_WRITE_TYPES = new Set(['put', 'patch', 'delete', 'message', 'publish']);
// For now we use this as the private property mechanism for mapping records to entries.
// WeakMaps are definitely not the fastest form of private properties, but they are the only
// way to do this with how the objects are frozen for now.
export const entryMap = new WeakMap<any, Entry>();
/**
 * The shared base for decoded table records. Each encoder uses a subclass so its table-specific
 * computed-property prototype remains isolated, while callers can identify records independently
 * of whether msgpackr or structon decoded them.
 */
export class RecordObject {
	getUpdatedTime(): number {
		return entryMap.get(this)?.version;
	}
	getExpiresAt(): number {
		return entryMap.get(this)?.expiresAt;
	}
}
// msgpackr's RESERVE_START_SPACE option carries the reserved byte count in the LOW BYTE of the same
// word as its flags (`encodeOptions & 0xff`, msgpackr `pack`), so the metadata prefix this encoder
// reserves cannot exceed it.
const MAX_RESERVED_START_SPACE = 255;
export let lastValueEncoding: Buffer | undefined;
let timestampNextEncoding = 0,
	metadataInNextEncoding = -1,
	expiresAtNextEncoding = -1,
	replicaDeadlineNextEncoding: number | undefined,
	residencyIdAtNextEncoding = 0,
	residencySlotAtNextEncoding: number | undefined,
	nodeIdAtNextEncoding = -1,
	additionalAuditRefsNextEncoding: Array<{ version: number; nodeId: number }> | undefined,
	receivedIdentityRefsNextEncoding: Array<{ version: number; nodeId: number }> | undefined,
	copiedDeleteBoundaryNextEncoding: { version: number; nodeId: number } | undefined;
// tracking metadata with a singleton works better than trying to alter response of getEntry/get and coordinating that across caching layers
export let lastMetadata: Entry | null = null;
let strictDecodeDepth = 0;

/**
 * Runs a synchronous read with record decode failures thrown instead of read as `null`, for a caller
 * that must not mistake an undecodable record for a deleted one.
 */
export function decodeStrictly<T>(read: () => T): T {
	strictDecodeDepth++;
	try {
		return read();
	} finally {
		strictDecodeDepth--;
	}
}
/**
 * A resolver owns its attribute's name, so no durable form of a record may carry a value under it.
 * A value gets there either through the response `toJSON` the table installs on the record prototype
 * (msgpackr consults an instance's toJSON when it encodes one) or as an own key from a source or
 * peer payload.
 */
export function storedFieldsOnly(encoder: any, record: any) {
	if (record === null || typeof record !== 'object') return record;
	// Optional: this also runs for a store whose encode hook was grafted onto a foreign encoder
	// (copyDb's migration target), which carries no table schema.
	const resolved = encoder?.resolvedAttributeNames;
	if (resolved === undefined) return record;
	const resolvedList = encoder.resolvedAttributeNamesList ?? Array.from(resolved);
	// A typed-struct instance keeps its stored fields as accessors on a structon-generated child
	// prototype carrying structon's own toJSON, so it never reaches the response projection — and
	// copying its own keys would encode an empty record.
	let project =
		encoder.surfacedToJSON !== undefined &&
		record.toJSON === encoder.surfacedToJSON &&
		record[SOURCE_SYMBOL] === undefined;
	if (!project && typeof record.toJSON === 'function' && record[SOURCE_SYMBOL] === undefined) {
		// A class instance with its own serialization: the encoder will consult that toJSON, so the
		// projection has to run on its OUTPUT, or the serialized form smuggles resolver-owned keys past
		// a check that only saw the instance. A non-object (or self) result is left for the encoder,
		// which invokes toJSON again — serializers are assumed pure.
		const json = record.toJSON();
		if (json !== record && json !== null && typeof json === 'object') record = json;
	}
	if (!project) {
		for (let i = 0; i < resolvedList.length; i++) {
			if (Object.hasOwn(record, resolvedList[i])) {
				project = true;
				break;
			}
		}
	}
	if (!project) return record;
	const stored = {};
	for (const key of Object.keys(record)) {
		if (resolved.has(key)) continue;
		// '__proto__' as an own key must stay a data property: plain assignment would run the inherited
		// setter, dropping the field from the durable write and swapping the temporary's prototype.
		if (key === '__proto__')
			Object.defineProperty(stored, key, { value: record[key], enumerable: true, writable: true, configurable: true });
		else stored[key] = record[key];
	}
	return stored;
}

/**
 * A resolver-owned name is skipped rather than assigned during record-instance promotion: through a
 * read-only resolver the assignment throws, and through a writable one (a many-to-one
 * `@relationship`) it would derive a foreign key from the stale stored value.
 */
export function assignStoredFields(target: any, source: any, encoder: any) {
	const resolved = encoder?.resolvedAttributeNames;
	if (resolved === undefined) return Object.assign(target, source);
	// Own keys, matching the Object.assign fallback above and storedFieldsOnly: a decoded plain
	// object has no inherited enumerables of its own, so walking the chain could only ever pick up
	// somebody else's (a polluted Object.prototype included).
	for (const key of Object.keys(source)) {
		if (resolved.has(key)) continue;
		if (key === '__proto__')
			Object.defineProperty(target, key, { value: source[key], enumerable: true, writable: true, configurable: true });
		else target[key] = source[key];
	}
	return target;
}

export class RecordEncoder extends StructonEncoder {
	rootStore: any;
	rocksStore: any;
	declare saveStructures: any;
	declare getStructures: any;
	declare _writeStruct: any;
	declare typedStructs: any[];
	declare structures: any[];
	declare maxOwnStructures: number;
	randomAccessStructure = false;
	structureUpdate?: any;
	// Set by TableResource.updatedAttributes. Undefined for a store with no resolved attributes, which
	// is what keeps the projection off that store's writes entirely.
	resolvedAttributeNames?: Set<string>;
	resolvedAttributeNamesList?: string[];
	surfacedToJSON?: () => any;
	isRocksDB: boolean;
	name: string;
	useVersions: boolean;
	// Self-versioning mode for stores whose writes never stage a timestamp (HNSW/custom-index
	// object stores). When set, each encode stamps a fresh monotonic version into the 8-byte
	// metadata prefix so the value carries a version the RocksDB Verification Table can extract —
	// enabling race-safe cache verification of graph nodes during traversal. Unlike primary-record
	// writes, this never reads or clears the shared timestampNextEncoding global (harper#1307).
	autoVersion = false;
	constructor(options) {
		options.useBigIntExtension = true;
		// Bound the per-encoder typed-structure dictionary. It is append-only and pinned on the
		// long-lived primary store, so a wide/sparse schema (whose records vary by per-field value
		// width) can grow it unbounded and exhaust memory. Caller-overridable; default caps it.
		options.maxOwnStructures ??= DEFAULT_MAX_TYPED_STRUCTURES;
		/**
		 * The base class for records that provides the read-only methods for accessing
		 * metadata and will be assigned computed property getters. On its own, these instances
		 * are usually frozen, but this can be extended (by the Updatable class) for providing
		 * mutation methods.
		 */
		class StoreRecordObject extends RecordObject {}

		options.structPrototype = StoreRecordObject.prototype;
		super(options);
		// Whether this store carries per-record version/timestamp metadata. Only versioned stores
		// (primary table DBIs) prefix records with the metadata header; non-versioned internal DBIs
		// (e.g. __dbis__, useVersions=false) must not — see the encode hook + harper#1307. Default to
		// true when unspecified so an option that doesn't propagate can't silently strip prefixes.
		this.useVersions = options.useVersions !== false;
		this.randomAccessStructure = options.randomAccessStructure === true;
		// structon (the StructonEncoder base) always installs the struct write hook. For DBIs
		// that don't opt into struct mode (non-primary, e.g. __dbis__), force it to bail (return
		// 0) so objects are written in plain msgpackr records mode — decodable by readers without
		// struct support (msgpackr v1 / Harper v4 downgrade). We make it bail rather than clear
		// it so msgpackr keeps the struct-safe integer boundary: top-level integers 0x20-0x3f are
		// written as uint8 rather than bare fixints, which the retained struct READ hook would
		// otherwise misread as struct headers (e.g. a scalar NEXT_TABLE_ID >= 32 in __dbis__).
		// The read hook stays intact so records already written in struct mode by a prior v5 still
		// decode.
		if (!options.randomAccessStructure) this._writeStruct = () => 0;
		const superEncode = this.encode;
		this.encode = function (record, options?) {
			// Explicit opt-out only: `this` may be a foreign encoder this hook was grafted onto
			// (copyDb patches the migration target's plain msgpackr encoder with it), where
			// useVersions is undefined. Treating undefined as non-versioned silently stripped the
			// metadata prefix from every LMDB→RocksDB migrated record (harper#2012).
			if (this.useVersions === false) {
				// harper#1307: this store does not carry version metadata, so it never prefixes its records.
				// Encode plainly and LEAVE any in-flight *NextEncoding globals untouched for their real owner:
				// they belong to a versioned write (recordUpdater staged the primary's metadata and a nested
				// __dbis__ write — e.g. via getThisNodeId — runs before the primary encode; or they leaked from
				// a versioned write whose encode was skipped). Consuming/clearing them here would strip the
				// primary record's prefix, and prefixing OUR record (e.g. a __dbis__ `seq` cursor) makes it
				// undecodable on the non-versioned read path (null → replication wedge).
				lastValueEncoding = superEncode.call(this, record, options);
				return lastValueEncoding;
			}
			if (this.autoVersion && this.isRocksDB) {
				// Self-versioned index store (RocksDB only — the Verification Table is RocksDB-specific):
				// prefix the record-encoder metadata header so each node carries a version the VT can
				// extract and the decode path recognises. The header is [8-byte BE float64 version]
				// [4-byte BE metadata word], exactly the format decode() expects: the version's first
				// byte (0x42 for current-era ms timestamps) triggers metadata detection, and the
				// ACTION_32_BIT-tagged flags word (flags = 0 — no expiration/residency/etc.) is required
				// so decode consumes a metadata word rather than mis-reading the struct's first byte as
				// flags — the flags word being mandatory was the actual bug behind earlier failures,
				// NOT any struct incompatibility. Use the same reserve-start mechanism the primary
				// metadata path below uses (the 2048|valueStart option reserves valueStart bytes at the
				// front of the encode buffer; we write the header in place), which works fine with the
				// forced randomAccessStructure/typed-struct mode of custom-object indexes — verified
				// against the cold/frozen-read (#1161) and concurrent multi-worker (#386) suites. This
				// avoids a per-write extra allocation + full-payload copy. Never touch the shared
				// timestampNextEncoding/metadataInNextEncoding globals — those belong to the enclosing
				// primary-record write whose commit nests this index encode (harper#1307).
				const valueStart = 12; // 8-byte version + 4-byte metadata word
				const encoded = superEncode.call(this, record, options | 2048 | valueStart);
				const position = encoded.start || 0;
				const dataView =
					encoded.dataView || (encoded.dataView = new DataView(encoded.buffer, encoded.byteOffset, encoded.byteLength));
				dataView.setFloat64(position, getNextMonotonicTime()); // version (big-endian, rocksdb stores it directly)
				dataView.setUint32(position + 8, ACTION_32_BIT << 24); // metadata word: ACTION_32_BIT tag, flags = 0
				lastValueEncoding = encoded.subarray(position + valueStart, encoded.end);
				return encoded;
			}
			// this handles our custom metadata encoding, prefixing the record with metadata, including the local
			// timestamp into the audit record, invalidation status and residency information
			if (timestampNextEncoding || metadataInNextEncoding >= 0) {
				let valueStart = 0;
				const timestamp = timestampNextEncoding;
				if (timestamp) {
					valueStart += 8; // make room for local timestamp
					timestampNextEncoding = 0;
				}
				let metadata = metadataInNextEncoding;
				const expiresAt = expiresAtNextEncoding;
				let replicaDeadline: number | undefined;
				const residencyId = residencyIdAtNextEncoding;
				const residencySlot = residencySlotAtNextEncoding;
				const nodeId = nodeIdAtNextEncoding;
				const logKeyRefs = additionalAuditRefsNextEncoding;
				const identityRefs = receivedIdentityRefsNextEncoding;
				const deleteBoundary = copiedDeleteBoundaryNextEncoding;
				const logKeyRefCount = logKeyRefs?.length ?? 0;
				const identityRefCount = identityRefs?.length ?? 0;
				const boundaryRefCount = deleteBoundary ? 1 : 0;
				let auditRefsToEncode = 0;
				let logKeyRefsToDrop = 0;
				let identityRefsToDrop = 0;
				let writtenPayloadFlags = 0;
				if (metadata >= 0) {
					valueStart += 4; // make room for metadata bytes
					metadataInNextEncoding = -1; // reset indicator to mean no metadata
					if (expiresAt >= 0) {
						valueStart += 8; // make room for expiration timestamp
						expiresAtNextEncoding = -1; // reset indicator to mean no expiration
						writtenPayloadFlags |= HAS_EXPIRATION;
						if (!(metadata & HAS_EXPIRATION)) {
							throw new Error('Expiration included, but not in metadata flags');
						}
					}
					if (metadata & HAS_REPLICA_DEADLINE) {
						replicaDeadline = replicaDeadlineNextEncoding;
						if (!Number.isFinite(replicaDeadline)) throw new Error('Replica deadline missing from flagged record');
						valueStart += 8;
						replicaDeadlineNextEncoding = undefined;
					}
					if (residencyId) {
						valueStart += 4; // make room for residency id
						residencyIdAtNextEncoding = 0; // reset indicator to mean no residency id
						writtenPayloadFlags |= HAS_RESIDENCY_ID;
						if (!(metadata & HAS_RESIDENCY_ID)) {
							throw new Error('Residency id included, but not in metadata flags');
						}
					}
					if (residencySlot !== undefined) {
						valueStart += 2;
						residencySlotAtNextEncoding = undefined;
						writtenPayloadFlags |= HAS_RESIDENCY_SLOT;
						if (!(metadata & HAS_RESIDENCY_SLOT)) throw new Error('Residency slot missing its metadata flag');
					}
					if (nodeId >= 0) {
						valueStart += 4; // make room for node id
						nodeIdAtNextEncoding = -1; // reset indicator to mean no node id
						writtenPayloadFlags |= HAS_NODE_ID;
						if (!(metadata & HAS_NODE_ID)) {
							throw new Error('Node id included, but not in metadata flags');
						}
					}
					if (logKeyRefCount + identityRefCount + boundaryRefCount > 0) {
						// `valueStart` is OR'd into msgpackr's encode options below, where the reserved-space field
						// is the LOW BYTE (RESERVE_START_SPACE): a valueStart over 255 wraps, so the record is
						// written with a prefix neither side agrees on and decodes as garbage. The persisted ref
						// count is one byte too. Refs are best-effort — an audited in-order write drops them outright —
						// so over budget the oldest are dropped, identities first (they only answer a re-delivery, a
						// log key also leads the walk to a branch), and never the first log key (the addressable audit
						// head when the record and log clocks diverge) nor the last of either kind (the newest receipt
						// the re-delivery guard matches, whichever kind it is). (harper#2642) A copied-delete boundary
						// is never dropped: nothing else records the delete.
						const budget = Math.floor((MAX_RESERVED_START_SPACE - valueStart - 1) / 12) - boundaryRefCount;
						const excess = Math.max(0, logKeyRefCount + identityRefCount - budget);
						identityRefsToDrop = Math.min(excess, Math.max(0, identityRefCount - 1));
						logKeyRefsToDrop = excess - identityRefsToDrop;
						auditRefsToEncode = logKeyRefCount + identityRefCount - excess + boundaryRefCount;
						valueStart += 1 + auditRefsToEncode * 12; // 1 byte for count + 8 bytes version + 4 bytes nodeId per ref
						additionalAuditRefsNextEncoding = undefined;
						receivedIdentityRefsNextEncoding = undefined;
						copiedDeleteBoundaryNextEncoding = undefined;
						writtenPayloadFlags |= HAS_ADDITIONAL_AUDIT_REFS;
					}
					// decode reads a payload for each of these flags, so a bare flag would shift the body into the header
					const missingPayloadFlags = metadata & PAYLOAD_FLAGS & ~writtenPayloadFlags;
					if (missingPayloadFlags)
						throw new Error(
							`Record metadata flags 0x${missingPayloadFlags.toString(16)} are set without their payload`
						);
				}
				const encoded = superEncode.call(this, record, options | 2048 | valueStart); // encode with 8 bytes reserved space for txnId
				let position = encoded.start || 0;
				const bodyStart = position + valueStart;
				lastValueEncoding = encoded.subarray(bodyStart, encoded.end);
				const dataView =
					encoded.dataView || (encoded.dataView = new DataView(encoded.buffer, encoded.byteOffset, encoded.byteLength));
				if (timestamp) {
					if (this.isRocksDB) {
						// rocksdb, just store the version directly as the timestamp
						dataView.setFloat64(position, timestamp);
					} else {
						// we apply the special instruction bytes that tell lmdb-js how to assign the timestamp
						TIMESTAMP_PLACEHOLDER[4] = timestamp;
						TIMESTAMP_PLACEHOLDER[5] = timestamp >> 8;
						encoded.set(TIMESTAMP_PLACEHOLDER, position);
					}
					position += 8;
				}
				if (blobsWereEncoded) metadata |= HAS_BLOBS;
				if (auditRefsToEncode > 0) metadata |= HAS_ADDITIONAL_AUDIT_REFS;
				if (metadata >= 0) {
					metadata =
						lastValueEncoding.length === 1 && lastValueEncoding[0] === MSGPACK_NIL
							? metadata | NULL_RECORD
							: metadata & ~NULL_RECORD;
					dataView.setUint32(position, metadata | (ACTION_32_BIT << 24)); // use the extended action byte
					position += 4;
					if (position === bodyStart) return encoded;
					if (expiresAt >= 0) {
						dataView.setFloat64(position, expiresAt);
						position += 8;
					}
					if (metadata & HAS_REPLICA_DEADLINE) {
						dataView.setFloat64(position, replicaDeadline);
						position += 8;
					}
					if (residencyId) {
						dataView.setUint32(position, residencyId);
						position += 4;
					}
					if (residencySlot !== undefined) {
						dataView.setUint16(position, residencySlot);
						position += 2;
					}
					if (nodeId >= 0) {
						dataView.setUint32(position, nodeId);
						position += 4;
					}
					if (auditRefsToEncode > 0) {
						encoded[position++] = auditRefsToEncode;
						for (let index = 0; index < logKeyRefCount; index++) {
							if (index > 0 && index <= logKeyRefsToDrop) continue;
							const ref = logKeyRefs[index];
							dataView.setFloat64(position, ref.version);
							position += 8;
							dataView.setUint32(position, ref.nodeId);
							position += 4;
						}
						for (let index = identityRefsToDrop; index < identityRefCount; index++) {
							const ref = identityRefs[index];
							dataView.setFloat64(position, ref.version);
							position += 8;
							dataView.setUint32(position, ((ref.nodeId ?? 0) | RECEIVED_IDENTITY_REF) >>> 0);
							position += 4;
						}
						if (deleteBoundary) {
							dataView.setFloat64(position, deleteBoundary.version);
							position += 8;
							dataView.setUint32(position, ((deleteBoundary.nodeId ?? 0) | COPIED_DELETE_REF) >>> 0);
							position += 4;
						}
					}
				}
				return encoded;
			} else {
				lastValueEncoding = superEncode.call(this, record, options);
				return lastValueEncoding;
			}
		};
		const superSaveStructures = this.saveStructures;
		const superGetStructures = this.getStructures;
		this.saveStructures = function (structures, isCompatible): boolean | undefined {
			const targetStore = this.isRocksDB ? this.rootStore : this.rocksStore;
			if (targetStore) {
				// transactionSync returns the callback's value on commit, but returns `undefined`
				// when the txn was aborted (it swallows ERR_ALREADY_ABORTED). The success path here
				// returns an explicit `true`; anything else means the shared structures were NOT
				// durably committed (a CAS conflict → `false`, or a swallowed abort → `undefined`).
				//
				// We must report a non-commit as `false` (not the buggy `undefined`, which msgpackr
				// reads as success and then writes a record referencing a structure that was never
				// saved → later "Record id is not defined" on decode). Returning `false` makes msgpackr
				// re-pack against the durable dictionary, so the record always references a persisted structure.
				const sharedStructuresKey = this.isRocksDB
					? [Symbol.for('structures'), this.name]
					: targetStore.store.sharedStructuresKey;
				const encodedStructures = asBinary(structuresEncoder.encode(structures));
				const committed = targetStore.transactionSync(
					(txn) => {
						const existingStructuresBuffer = txn.getBinarySync(sharedStructuresKey);
						let existingStructures: any;
						if (existingStructuresBuffer?.length) {
							existingStructures = this.decode(existingStructuresBuffer);
							if (!existingStructures || typeof existingStructures !== 'object') {
								throw new Error(`Failed to decode existing structures for ${this.name ?? 'unnamed store'}`);
							}
						}
						if (typeof isCompatible == 'function') {
							if (!isCompatible(existingStructures)) return false;
						} else if (existingStructures && existingStructures.length !== isCompatible) {
							return false;
						}
						txn.putSync(sharedStructuresKey, encodedStructures);
						return true;
					},
					{ retryOnBusy: true }
				);
				// Only record the structure update once the txn has actually committed. Setting it
				// inside the callback would leave it dangling on an aborted txn and could flag a
				// HAS_STRUCTURE_UPDATE in the audit log for a structure that was never persisted.
				if (committed === true) {
					this.structureUpdate = structures;
					this.checkStructureCapacity();
					return true;
				}
				return false;
			} else {
				const result = superSaveStructures.call(this, structures, isCompatible);
				this.structureUpdate = structures;
				if (result !== false) this.checkStructureCapacity();
				return result;
			}
		};
		this.getStructures = function (): any {
			const targetStore = this.isRocksDB ? this.rootStore : this.rocksStore;
			if (targetStore) {
				const sharedStructuresKey = this.isRocksDB
					? [Symbol.for('structures'), this.name]
					: targetStore.store.sharedStructuresKey;
				const buffer = targetStore.getBinarySync(sharedStructuresKey);
				return buffer ? this.decode(buffer) : undefined;
			} else {
				// msgpackr only defines getStructures when the option was supplied; a store with no
				// shared-structures mechanism has no durable dictionary to report.
				return superGetStructures?.call(this);
			}
		};
	}
	/**
	 * Sizes of this store's record-structure dictionaries. Read from the durable payload, not this
	 * encoder's arrays: each worker owns an encoder and loads lazily, so a worker that never encoded
	 * for this store holds empty arrays for a store whose dictionary is full.
	 */
	getStructureCounts(): StructureCounts {
		const { typed, classic } = countDurableStructures(this.getStructures(), this.typedStructs?.length ?? 0);
		return {
			typed,
			classic,
			typedLimit: this.maxOwnStructures ?? DEFAULT_MAX_TYPED_STRUCTURES,
			typedEnabled: this.randomAccessStructure,
		};
	}
	/**
	 * Warn once per encoder when its typed dictionary is at the bound. Fires from the post-save path,
	 * so it needs some structure save to happen -- any save, including a classic one -- and it needs
	 * this encoder to have loaded the dictionary. Several workers can therefore each warn for one
	 * table, and a worker that never saves after loading a full dictionary stays silent. The counts
	 * above are the reliable signal; this is the heads-up. It must not escape into the save's return
	 * value -- the structures are committed.
	 */
	#reportedStructureSaturation = false;
	checkStructureCapacity() {
		if (this.#reportedStructureSaturation) return;
		const typedLimit = this.maxOwnStructures ?? DEFAULT_MAX_TYPED_STRUCTURES;
		if ((this.typedStructs?.length ?? 0) < typedLimit) return;
		this.#reportedStructureSaturation = true;
		try {
			harperLogger.warn(
				`Typed-structure dictionary for store ${this.name ?? this.rootStore?.name ?? '(unnamed)'} reached its limit of ` +
					`${typedLimit} structures; new record shapes will be stored without random-access field ` +
					'encoding. Dictionary size follows the variety of shapes written -- field set, key order, ' +
					'and per-field value width -- not column count (see HarperFast/harper#2220).'
			);
		} catch {
			// the structures are already committed; a failing sink must not fail the write
		}
	}
	decode(buffer, options) {
		lastMetadata = null;
		const start = options?.start || 0;
		const end = options > -1 ? options : options?.end || buffer.length;
		let nextByte = buffer[start];
		let metadataFlags = 0;
		try {
			// The metadata/timestamp prefix is detected heuristically by the first byte. For rocksdb a
			// local-timestamp prefix starts with 66 — but 66 (0x42) is also classic shared-structure
			// record-id #2, so a timestamp-less classic record beginning with that id is misread as a
			// timestamped record (8 bytes stripped → corrupt). Callers that pass a value known to have no
			// prefix (e.g. the audit store's getValue) set options.noMetadata to skip the heuristic. Typed
			// structs start at 0x20-0x3f and never hit this, which is why it only surfaces with classic
			// structures (typed structures off).
			if (!options?.noMetadata && ((this.isRocksDB && nextByte === 66) || (nextByte < 32 && end > 2))) {
				// record with metadata
				// this means that the record starts with a local timestamp (that was assigned by lmdb-js).
				// we copy it so we can decode it as float-64; we need to do it first because if structural data
				// is loaded during decoding the buffer can actually mutate
				let position = start;
				let localTime;
				if (this.isRocksDB) {
					buffer.copy(TIMESTAMP_HOLDER, 0, position);
					position += 8;
					localTime = TIMESTAMP_VIEW.getFloat64(0);
					nextByte = buffer[position];
				} else if (nextByte === 2) {
					if (buffer.copy) {
						buffer.copy(TIMESTAMP_HOLDER, 0, position);
						position += 8;
					} else {
						for (let i = 0; i < 8; i++) TIMESTAMP_HOLDER[i] = buffer[position++];
					}
					localTime = getTimestamp();
					nextByte = buffer[position];
				}
				let expiresAt,
					replicaDeadline,
					residencyId,
					residencySlot,
					nodeId,
					additionalAuditRefs,
					receivedIdentityRefs,
					copiedDeleteBoundary;
				if (nextByte < 32) {
					if (nextByte === ACTION_32_BIT) {
						const dataView =
							buffer.dataView || (buffer.dataView = new DataView(buffer.buffer, buffer.byteOffset, buffer.byteLength));
						metadataFlags = dataView.getUint32(position) & ~NULL_RECORD;
						position += 4;
					} else {
						metadataFlags = nextByte | (buffer[position + 1] << 5);
						position += 2;
					}
					if (metadataFlags & (HAS_EXPIRATION | HAS_REPLICA_DEADLINE)) {
						const dataView =
							buffer.dataView || (buffer.dataView = new DataView(buffer.buffer, buffer.byteOffset, buffer.byteLength));
						if (metadataFlags & HAS_EXPIRATION) {
							expiresAt = dataView.getFloat64(position);
							position += 8;
						}
						if (metadataFlags & HAS_REPLICA_DEADLINE) {
							replicaDeadline = dataView.getFloat64(position);
							position += 8;
						}
					}
					if (metadataFlags & HAS_RESIDENCY_ID) {
						// we need to read the residency id
						const dataView =
							buffer.dataView || (buffer.dataView = new DataView(buffer.buffer, buffer.byteOffset, buffer.byteLength));
						residencyId = dataView.getUint32(position);
						position += 4;
					}
					if (metadataFlags & HAS_RESIDENCY_SLOT) {
						const dataView =
							buffer.dataView || (buffer.dataView = new DataView(buffer.buffer, buffer.byteOffset, buffer.byteLength));
						residencySlot = dataView.getUint16(position);
						position += 2;
					}
					if (metadataFlags & HAS_NODE_ID) {
						// we need to read the node id
						const dataView =
							buffer.dataView || (buffer.dataView = new DataView(buffer.buffer, buffer.byteOffset, buffer.byteLength));
						nodeId = dataView.getUint32(position);
						position += 4;
					}
					if (metadataFlags & HAS_ADDITIONAL_AUDIT_REFS) {
						// we need to read the additional audit refs
						const dataView =
							buffer.dataView || (buffer.dataView = new DataView(buffer.buffer, buffer.byteOffset, buffer.byteLength));
						const count = buffer[position++];
						for (let i = 0; i < count; i++) {
							const version = dataView.getFloat64(position);
							position += 8;
							const refNodeId = dataView.getUint32(position);
							position += 4;
							if (refNodeId >= RECEIVED_IDENTITY_REF)
								(receivedIdentityRefs ??= []).push({ version, nodeId: refNodeId - RECEIVED_IDENTITY_REF });
							else if (refNodeId & COPIED_DELETE_REF)
								copiedDeleteBoundary = { version, nodeId: refNodeId - COPIED_DELETE_REF };
							else (additionalAuditRefs ??= []).push({ version, nodeId: refNodeId });
						}
					}
				}

				const value = decodeFromDatabase(
					() =>
						options?.valueAsBuffer
							? buffer.subarray(position, end)
							: super.decode(buffer.subarray(position, end), end - position),
					this.rootStore
				);
				lastMetadata = {
					localTime,
					version: localTime,
					[METADATA]: metadataFlags,
					expiresAt,
					residencyId,
					nodeId,
					additionalAuditRefs,
					receivedIdentityRefs,
					copiedDeleteBoundary,
					size: end - start,
					value,
				} as any;
				if (replicaDeadline !== undefined) lastMetadata.replicaDeadline = replicaDeadline;
				if (residencySlot !== undefined) lastMetadata.residencySlot = residencySlot;
				if (this.isRocksDB) return lastMetadata;
				return value;
			} // else a normal entry
			return options?.valueAsBuffer ? buffer : decodeFromDatabase(() => super.decode(buffer, options), this.rootStore);
		} catch (error) {
			if (strictDecodeDepth > 0) throw error;
			const hexPreview = buffer.slice(0, 40).toString('hex');
			if (isMissingStructureError(error)) {
				// This record references a shared structure that is genuinely absent on this node — the
				// dependency already reloaded from durable storage and retried before throwing (typically a
				// replica that received the record but not the structure-buffer update; see
				// HarperFast/harper#1163). We still return null so internal reads (e.g. the metadata/__dbis__
				// scan during initialization) remain non-fatal, but surface the otherwise-silent condition
				// distinctly — a dedicated warning plus an analytics counter — so the dropped record is
				// detectable and alertable rather than laundered as legitimate emptiness into query results,
				// caches, and downstream consumers.
				// this.name is set on the RocksDB encoder; for LMDB fall back to the root store's name so
				// the metric/warning still attribute the dropped record to a store.
				const storeName = this.name ?? this.rootStore?.name;
				recordAction(true, MISSING_STRUCTURE_METRIC, storeName);
				harperLogger.warn(
					'Record references a shared structure missing on this node; decoded as null (see HarperFast/harper#1163)',
					error,
					'store: ' + storeName,
					'data: ' + hexPreview
				);
				return null;
			}
			harperLogger.status({ problem: 'database.record-decode', expires: 120 });
			harperLogger.error('Error decoding record', error, 'data: ' + hexPreview);
			return null;
		}
	}
}
function getTimestamp() {
	TIMESTAMP_HOLDER[0] = TIMESTAMP_HOLDER[0] ^ 0x40; // restore the first byte, we xor to differentiate the first byte from structures
	return TIMESTAMP_VIEW.getFloat64(0);
}

export function handleLocalTimeForGets(store, rootStore) {
	if ((store as any).isPrimaryRocksDatabase) {
		(store as any).initStore(rootStore);
		return store;
	}
	store.readCount = 0;
	store.cachePuts = false;
	store.rootStore = rootStore;
	store.encoder.rootStore = rootStore;
	store.decoder = store.encoder;
	// the store's prototype carries the computed-attribute getters
	const asRecordObject = (value) =>
		value?.constructor === Object
			? assignStoredFields(new store.encoder.structPrototype.constructor(), value, store.encoder)
			: value;
	if (store.cache) {
		// the WeakRef lmdb-js makes of this value cannot be retargeted, so it must be the promoted record
		const cacheSetValue = store.cache.setValue;
		store.cache.setValue = function (key, value, expirationPriority) {
			return cacheSetValue.call(this, key, asRecordObject(value), expirationPriority);
		};
	}
	const storeGetEntry = store.getEntry;

	store.getEntry = function (id, options) {
		store.readCount++;
		lastMetadata = null;
		let entry: Entry = storeGetEntry.call(this, id, options);
		if (lastMetadata) {
			entry.metadataFlags = lastMetadata[METADATA];
			entry.localTime = lastMetadata.localTime;
			entry.residencyId = lastMetadata.residencyId;
			if (lastMetadata.replicaDeadline !== undefined) entry.replicaDeadline = lastMetadata.replicaDeadline;
			if (lastMetadata.residencySlot !== undefined) entry.residencySlot = lastMetadata.residencySlot;
			entry.nodeId = lastMetadata.nodeId;
			entry.additionalAuditRefs = lastMetadata.additionalAuditRefs;
			entry.receivedIdentityRefs = lastMetadata.receivedIdentityRefs;
			if (lastMetadata.copiedDeleteBoundary) entry.copiedDeleteBoundary = lastMetadata.copiedDeleteBoundary;
			entry.size = lastMetadata.size;
			if (lastMetadata.expiresAt >= 0) {
				entry.expiresAt = lastMetadata.expiresAt;
			}
			if (entry.value) {
				entryMap.set(entry.value, entry); // allow the record to access the entry
			}
			entry.key = id;
		}
		return entry && withEntry(entry);
		// if we have decoded with metadata, we want to pull it out and assign to this entry
		function withEntry(entry) {
			if (entry.value) {
				entry.value = asRecordObject(entry.value);
				entryMap.set(entry.value, entry); // allow the record to access the entry
			}
			entry.key = id;
			return entry;
		}
	};

	store.getSync = function (id, options) {
		const entry = store.getEntry(id, options);
		const value = entry?.value;
		if (value) {
			entryMap.set(value, entry);
		}
		return value;
	};
	store.get = function (id, options) {
		return when(store.getEntry(id, { ...options, async: true }), (entry) => {
			const value = entry?.value;
			if (value) {
				entryMap.set(value, entry);
			}
			return value;
		});
	};

	//store.pendingTimestampUpdates = new Map();
	const storeGetRange = store.getRange;
	store.getRange = function (options) {
		const iterable = storeGetRange.call(this, options);
		if (options.valuesForKey) {
			return iterable.map((value) => value?.value);
		}
		if (options.values === false || options.onlyCount) return iterable;
		return iterable.map((entry) => {
			// if we have metadata, move the metadata to the entry
			if (lastMetadata) {
				entry.metadataFlags = lastMetadata[METADATA];
				entry.localTime = lastMetadata.localTime;
				entry.residencyId = lastMetadata.residencyId;
				if (lastMetadata.replicaDeadline !== undefined) entry.replicaDeadline = lastMetadata.replicaDeadline;
				if (lastMetadata.residencySlot !== undefined) entry.residencySlot = lastMetadata.residencySlot;
				entry.nodeId = lastMetadata.nodeId;
				entry.additionalAuditRefs = lastMetadata.additionalAuditRefs;
				entry.receivedIdentityRefs = lastMetadata.receivedIdentityRefs;
				if (lastMetadata.copiedDeleteBoundary) entry.copiedDeleteBoundary = lastMetadata.copiedDeleteBoundary;
				entry.size = lastMetadata.size;
				if (lastMetadata.expiresAt >= 0) entry.expiresAt = lastMetadata.expiresAt;
				lastMetadata = null;
			}
			if (entry.value) entry.value = asRecordObject(entry.value);
			return entry;
		});
	};

	// add read transaction tracking (LMDB only — RocksDB primary stores are PrimaryRocksDatabase and
	// return early above; only LMDB stores reach here)
	const txn = store.useReadTransaction();
	txn.done();
	if (!txn.done.isTracked) {
		const Txn = txn.constructor;
		const use = txn.use;
		const done = txn.done;
		Txn.prototype.use = function () {
			if (!this.timerTracked) {
				this.timerTracked = true;
				trackedTxns.push(new WeakRef(this));
			}
			use.call(this);
		};
		Txn.prototype.done = function () {
			if (this.isDone) return;
			done.call(this);
			this.openTimer = 0; // reset so idle pool time doesn't accumulate toward the stale-open threshold
			if (this.isDone) {
				for (let i = 0; i < trackedTxns.length; i++) {
					const txn = trackedTxns[i].deref();
					if (!txn || txn.isDone || txn.isCommitted) {
						trackedTxns.splice(i--, 1);
					}
				}
			}
		};
		Txn.prototype.done.isTracked = true;
	}

	return store;
}
const trackedTxns: WeakRef<any>[] = [];
const configValue = envMngr.get(CONFIG_PARAMS.STORAGE_MAX_READ_TRANSACTION_OPEN_TIME) ?? 300000;
let READ_TXN_TIMEOUT_TICKS = Math.round(configValue / 15000);
export function checkReadTxnTimeouts() {
	for (let i = 0; i < trackedTxns.length; i++) {
		const txn = trackedTxns[i].deref();
		if (!txn || txn.isDone || txn.isCommitted) trackedTxns.splice(i--, 1);
		else if (txn.notCurrent) {
			if (txn.openTimer) {
				if (txn.openTimer > 3) {
					if (txn.openTimer > READ_TXN_TIMEOUT_TICKS) {
						harperLogger
							.status({ problem: 'database.read-txn-critical', expires: 120 })
							.error(
								`Read transaction detected that has been open too long (over ${Math.round(READ_TXN_TIMEOUT_TICKS * 15)} seconds), ending transaction`,
								txn
							);
						trackedTxns.splice(i--, 1);
						txn.timerTracked = false;
						txn.openTimer = 0;
						try {
							txn.done();
						} catch (error) {
							harperLogger.warn('Unexpected error force-closing stale LMDB read transaction', error);
						}
					} else
						harperLogger
							.status({ problem: 'database.read-txn-long', expires: 60 })
							.error(
								'Read transaction detected that has been open too long (over one minute), make sure read transactions are quickly closed',
								txn
							);
				}
				txn.openTimer++;
			} else txn.openTimer = 1;
		}
	}
}
setInterval(checkReadTxnTimeouts, 15000).unref();
export function setReadTxnExpiration(ms: number) {
	READ_TXN_TIMEOUT_TICKS = Math.round(ms / 15000);
	return trackedTxns;
}
export function setNextEncoding(
	timestamp: number,
	metadata: number,
	expiresAt = -1,
	nodeId = -1,
	residencyId = 0,
	residencySlot?: number,
	replicaDeadline?: number,
	auditRefs?: Pick<Entry, 'additionalAuditRefs' | 'receivedIdentityRefs' | 'copiedDeleteBoundary'>
) {
	replicaDeadlineNextEncoding = replicaDeadline;
	additionalAuditRefsNextEncoding =
		auditRefs?.additionalAuditRefs?.length > 0 ? auditRefs.additionalAuditRefs : undefined;
	receivedIdentityRefsNextEncoding =
		auditRefs?.receivedIdentityRefs?.length > 0 ? auditRefs.receivedIdentityRefs : undefined;
	copiedDeleteBoundaryNextEncoding = auditRefs?.copiedDeleteBoundary;
	timestampNextEncoding = timestamp;
	metadataInNextEncoding = metadata;
	expiresAtNextEncoding = expiresAt;
	nodeIdAtNextEncoding = nodeId;
	residencyIdAtNextEncoding = residencyId;
	residencySlotAtNextEncoding = residencySlot;
}
/**
 * Reset the module-level "next encoding" metadata to its no-metadata defaults. These globals are
 * set just before a versioned encode and consumed (and reset) by the encode hook. If the consuming
 * encode is skipped — e.g. a delete, whose record is never encoded — they would otherwise leak into
 * the next encode on ANY store, including a non-versioned DBI (__dbis__) that then prefixes its
 * record with another store's timestamp/nodeId and becomes undecodable. See harper#1307.
 */
export function clearNextEncoding() {
	timestampNextEncoding = 0;
	metadataInNextEncoding = -1;
	expiresAtNextEncoding = -1;
	replicaDeadlineNextEncoding = undefined;
	nodeIdAtNextEncoding = -1;
	residencyIdAtNextEncoding = 0;
	residencySlotAtNextEncoding = undefined;
	additionalAuditRefsNextEncoding = undefined;
	receivedIdentityRefsNextEncoding = undefined;
	copiedDeleteBoundaryNextEncoding = undefined;
}
export function recordUpdater(
	store,
	tableId,
	auditStore,
	retainAuditBlobs?: (id: any, entry: any, retained?: Set<string>, transaction?: any) => Set<string> | null | undefined
) {
	return function (
		id,
		record,
		existingEntry,
		newVersion,
		assignMetadata = 0, // metadata flags for the record
		audit?: boolean, // true -> audit this record. false -> do not. null -> retain any audit timestamp
		options?,
		type = 'put',
		resolveRecord?: boolean, // indicates that we are resolving (from source) record that was previously invalidated
		auditRecord?: any
	) {
		// harper#1309: reset so a record===undefined call (delete/no-op) cannot carry stale bytes
		// into the audit encodedRecord or write-size analytics of this call.
		lastValueEncoding = undefined;
		// Every durable form of the record — the stored value, the audit entry's encodedRecord and so the
		// transaction log and replication payload — comes from this record, so projecting it here covers
		// them all; nested values keep their own toJSON serialization.
		record = storedFieldsOnly(store.encoder, record);
		const isRocksDB = store instanceof RocksDatabase;
		let replacingAuditEntry;
		// determine if and how we apply the local timestamp
		if (isRocksDB) {
			// with rocksdb, we simplify to just storing the singular version/timestamp
			timestampNextEncoding = newVersion;
		} else if (audit == null)
			// if not auditing, there is no local timestamp to reference
			timestampNextEncoding = NO_TIMESTAMP;
		else if (
			resolveRecord &&
			existingEntry?.localTime &&
			(replacingAuditEntry = auditStore.get(existingEntry.localTime, tableId, id, existingEntry.nodeId))
		)
			// keep the local time only while its audit entry is there to replace: an appended entry is keyed by the
			// last assigned time, which is this write's own only when it assigns one
			timestampNextEncoding = TIMESTAMP_RECORD_PREVIOUS | TIMESTAMP_ASSIGN_PREVIOUS;
		else
			timestampNextEncoding = audit // for audit, we need it
				? existingEntry?.localTime // we already have a timestamp, we need to record the previous one in the audit log
					? TIMESTAMP_RECORD_PREVIOUS | 0x4000
					: TIMESTAMP_ASSIGN_NEW | 0x4000 // or just assign a new one
				: NO_TIMESTAMP;
		const expiresAt = options?.expiresAt;
		if (expiresAt >= 0) assignMetadata |= HAS_EXPIRATION;
		replicaDeadlineNextEncoding = options?.replicaDeadline;
		if (replicaDeadlineNextEncoding !== undefined) assignMetadata |= HAS_REPLICA_DEADLINE;
		metadataInNextEncoding = assignMetadata;
		expiresAtNextEncoding = expiresAt;
		const auditExpiresAt = options?.auditExpiresAt ?? expiresAt;
		// A rewrite of the unchanged value keeps the row's own answer: its version still identifies that value.
		if (
			record !== undefined &&
			(options?.unchangedValue
				? existingEntry?.metadataFlags & VERSION_REUSED
				: versionIsReused(newVersion, existingEntry))
		)
			metadataInNextEncoding |= VERSION_REUSED;
		const putOptions: {
			version: number;
			instructedWrite?: boolean;
			transaction?: any;
		} = {
			version: newVersion,
			instructedWrite: timestampNextEncoding > 0,
			transaction: options?.transaction,
		};
		let extendedType = 0;
		try {
			let previousResidencyId = existingEntry?.residencyId;
			const residencySlot = options?.residencySlot ?? existingEntry?.residencySlot;
			const previousResidencySlot = existingEntry?.residencySlot;
			if (residencySlot !== undefined) {
				if (!Number.isInteger(residencySlot) || residencySlot < 0 || residencySlot > 65535)
					throw new RangeError('Invalid sharding slot');
				residencySlotAtNextEncoding = residencySlot;
				metadataInNextEncoding |= HAS_RESIDENCY_SLOT;
				extendedType |= HAS_CURRENT_RESIDENCY_SLOT;
			} else residencySlotAtNextEncoding = undefined;
			if (previousResidencySlot !== undefined && (previousResidencySlot !== residencySlot || type === 'delete'))
				extendedType |= HAS_PREVIOUS_RESIDENCY_SLOT;
			const residencyId = options?.residencyId; //getResidency(record, previousResidencyId);
			const recordResidencyId = options?.recordResidencyId !== undefined ? options.recordResidencyId : residencyId;
			if (recordResidencyId) {
				residencyIdAtNextEncoding = recordResidencyId;
				metadataInNextEncoding |= HAS_RESIDENCY_ID;
			} else residencyIdAtNextEncoding = 0;
			if (residencyId) extendedType |= HAS_CURRENT_RESIDENCY_ID;
			// An absent row id reads as 0, which is another node's id unless this database's own id is 0.
			let recordNodeId = options?.recordNodeId ?? options?.nodeId;
			let thisNodeId: number | undefined;
			if (recordNodeId == null) {
				thisNodeId = options?.thisNodeId ?? getThisNodeId(auditStore);
				if (audit || thisNodeId) recordNodeId = thisNodeId;
			}
			if (recordNodeId >= 0) {
				nodeIdAtNextEncoding = recordNodeId;
				metadataInNextEncoding |= HAS_NODE_ID;
			} else nodeIdAtNextEncoding = -1;
			const additionalAuditRefs = options?.additionalAuditRefs;
			const receivedIdentityRefs = options?.receivedIdentityRefs;
			additionalAuditRefsNextEncoding = additionalAuditRefs?.length > 0 ? additionalAuditRefs : undefined;
			receivedIdentityRefsNextEncoding = receivedIdentityRefs?.length > 0 ? receivedIdentityRefs : undefined;
			// a record-less or unaudited copied write over a delete keeps that delete's identity, native or copied, unless the
			// stored boundary is later
			const headDelete =
				(type === 'message' ||
					type === 'publish' ||
					type === 'invalidate' ||
					type === 'relocate' ||
					options?.copyApply) &&
				existingEntry &&
				existingEntry.value == null &&
				existingEntry.metadataFlags & FULL_WRITE_HEAD &&
				!(existingEntry.metadataFlags & STUB_FLAGS)
					? { version: existingEntry.version, nodeId: existingEntry.nodeId ?? 0 }
					: undefined;
			const storedBoundary = existingEntry?.copiedDeleteBoundary;
			const existingBoundary =
				headDelete && !(storedBoundary?.version > headDelete.version) ? headDelete : storedBoundary;
			const copiedDeleteBoundary =
				options?.copiedDeleteBoundary ??
				(existingBoundary &&
				!(
					audit &&
					(type === 'put' || type === 'delete') &&
					assignMetadata & FULL_WRITE_HEAD &&
					(options?.recordVersion ?? newVersion) > existingBoundary.version
				)
					? existingBoundary
					: undefined);
			copiedDeleteBoundaryNextEncoding = isRocksDB && record !== undefined ? copiedDeleteBoundary : undefined;
			if (copiedDeleteBoundaryNextEncoding || additionalAuditRefsNextEncoding || receivedIdentityRefsNextEncoding)
				metadataInNextEncoding |= HAS_ADDITIONAL_AUDIT_REFS;
			const previousAdditionalAuditRefs = existingEntry?.additionalAuditRefs;
			if (previousAdditionalAuditRefs && previousAdditionalAuditRefs.length > 0) {
				extendedType |= HAS_ADDITIONAL_AUDIT_REFS_AUDIT;
			}
			if (options?.localOnly) {
				metadataInNextEncoding |= LOCAL_ONLY;
			}
			if (options?.localOnly || options?.auditLocalOnly) {
				extendedType |= LOCAL_ONLY;
			}
			if (previousResidencyId !== residencyId) {
				extendedType |= HAS_PREVIOUS_RESIDENCY_ID;
				if (!previousResidencyId) previousResidencyId = 0;
			}
			if (options?.auditExpiresAt === undefined ? assignMetadata & HAS_EXPIRATION : auditExpiresAt >= 0)
				extendedType |= HAS_EXPIRATION_EXTENDED_TYPE; // we need to record the expiration in the audit log
			if (options?.originatingOperation) extendedType |= HAS_ORIGINATING_OPERATION;
			if (options?.copyFrame) extendedType |= COPIED_RECORD;
			const notificationTarget = options?.transaction ?? options?.committedBy;
			let releaseBlobs: ReturnType<typeof captureBlobReclamation> | undefined;
			let retainedFileIds: Set<string> | undefined;
			if (existingEntry && existingEntry.value && type !== 'message' && existingEntry.metadataFlags & HAS_BLOBS) {
				// Delete the prior row's blob files — except any the new record still references.
				// Without the retention check, updating an unrelated attribute on a row that
				// carries a file-backed blob unlinks the blob ~deletionDelay ms later, leaving
				// the new (otherwise valid) row pointing at a missing file. See HarperFast/harper#641
				// (deployment tracking) for the production repro.
				if (record) {
					findBlobsInObject(record, (blob) => {
						const fileId = getFileId(blob);
						if (fileId) (retainedFileIds ??= new Set()).add(fileId);
					});
				}
				releaseBlobs = captureBlobReclamation(existingEntry.value, retainedFileIds);
				const auditFiles = retainAuditBlobs?.(id, existingEntry, retainedFileIds, notificationTarget);
				if (auditFiles) for (const fileId of auditFiles) (retainedFileIds ??= new Set()).add(fileId);
			}
			const reclaimAfterWrite =
				releaseBlobs &&
				((result: Promise<void>) => {
					// A failed encode, audit append or storage commit leaves the old row owning these files.
					const reclaim = () => releaseBlobs(retainedFileIds);
					if (notificationTarget) (notificationTarget.postCommitNotifications ??= new Set()).add(reclaim);
					else if (result?.then)
						result.then(
							(committed: unknown) => {
								if (committed !== false) reclaim();
							},
							() => {}
						);
					else reclaim();
				});
			let result: Promise<void>;
			if (record !== undefined) {
				result = encodeBlobsWithFilePath(
					() => (isRocksDB ? store.putSync(id, record, putOptions) : store.put(id, record, putOptions)),
					id,
					store.rootStore
				);
				if (blobsWereEncoded) {
					extendedType |= HAS_BLOBS;
				}
			}
			if (audit) {
				const username = typeof options?.user === 'string' ? options.user : options?.user?.username;
				if (auditRecord) {
					// The audit encodedRecord is durable record state too (it is the transaction log and the
					// replication payload), so it takes the same projection — except for message/publish
					// entries, whose auditRecord IS the published payload and must reach subscribers verbatim.
					if (type !== 'message' && type !== 'publish') auditRecord = storedFieldsOnly(store.encoder, auditRecord);
					encodeBlobsWithFilePath(() => store.encoder.encode(auditRecord), id, store.rootStore);
					if (blobsWereEncoded) {
						extendedType |= HAS_BLOBS;
					}
				}
				if (store.encoder?.structureUpdate) {
					extendedType |= HAS_STRUCTURE_UPDATE;
					store.encoder.structureUpdate = null;
				}
				const structureVersion = store.encoder.structures.length + (store.encoder.typedStructs?.length ?? 0);
				const nodeId = options?.nodeId ?? thisNodeId ?? getThisNodeId(auditStore) ?? 0;
				const viaNodeId = options?.viaNodeId ?? nodeId;
				if (resolveRecord && existingEntry?.localTime) {
					let replacingId = existingEntry.localTime;
					let replacingEntry;
					if (isRocksDB && existingEntry.additionalAuditRefs) {
						for (const ref of existingEntry.additionalAuditRefs) {
							const candidate = auditStore.get(ref.version, tableId, id, ref.nodeId, true);
							if (
								candidate?.version === existingEntry.version &&
								(candidate.nodeId ?? 0) === (existingEntry.nodeId ?? 0)
							) {
								replacingId = ref.version;
								replacingEntry = candidate;
								break;
							}
						}
					}
					replacingEntry ??= isRocksDB
						? auditStore.get(replacingId, tableId, id, existingEntry.nodeId, true)
						: replacingAuditEntry;
					if (replacingEntry) {
						const previousVersion = replacingEntry.previousVersion;
						result = auditStore[isRocksDB ? 'putSync' : 'put'](
							replacingId,
							{
								version: newVersion,
								tableId,
								recordId: id,
								previousVersion,
								nodeId,
								user: username,
								type,
								encodedRecord: lastValueEncoding,
								extendedType,
								residencyId,
								previousResidencyId,
								residencySlot,
								previousResidencySlot,
								expiresAt: auditExpiresAt,
								structureVersion,
								previousAdditionalAuditRefs,
							},
							{ transaction: options.transaction, nodeId, viaNodeId }
						);
						noteStagedAudit(options, extendedType);
						reclaimAfterWrite?.(result);
						return result;
					}
				}
				result = auditStore[isRocksDB ? 'putSync' : 'put'](
					record === undefined ? NEW_TIMESTAMP_PLACEHOLDER : LAST_TIMESTAMP_PLACEHOLDER,
					{
						version: options?.recordVersion ?? newVersion,
						tableId,
						recordId: id,
						previousVersion: isRocksDB ? existingEntry?.version : existingEntry?.localTime,
						nodeId,
						user: username,
						type,
						encodedRecord: lastValueEncoding,
						extendedType,
						residencyId,
						previousResidencyId,
						residencySlot,
						previousResidencySlot,
						expiresAt: auditExpiresAt,
						structureVersion,
						originatingOperation: options?.originatingOperation,
						previousAdditionalAuditRefs,
					},
					{
						// turn off append flag, as we are concerned this may be related to db corruption issues
						// append: type !== 'invalidate', // for invalidation, we expect the record to be rewritten, so we don't want to necessarily expect pure sequential writes that create full pages
						instructedWrite: true,
						transaction: options.transaction,
						nodeId,
						viaNodeId,
					}
				);
				noteStagedAudit(options, extendedType);
			}
			if (options?.tableToTrack && TRACKED_WRITE_TYPES.has(type)) {
				recordAction(lastValueEncoding?.length ?? 1, 'db-write', options.tableToTrack, null);
			}

			reclaimAfterWrite?.(result);
			return result;
		} catch (error) {
			error.message += ' id: ' + id + ' options: ' + putOptions;
			throw error;
		} finally {
			// harper#1307: clear the metadata globals staged above so they cannot leak past this call
			// into the next store's encode (notably a raw __dbis__ `seq`/residency write, which would
			// then be prefixed and become undecodable). Unconditional is safe: a successful put encodes
			// SYNCHRONOUSLY — rocksdb via putSync, and lmdb's put() also encodes inline at call time — so
			// the encode hook already consumed and reset these globals before this finally runs, making
			// the clear a no-op there. It only does work when no encode consumed them: a delete
			// (record === undefined, never encoded) or a write that threw before its encode.
			clearNextEncoding();
		}
	};
}
// a coordinated retry's put appends nothing (unless the attempt it retries wrote no batch); its write keeps what that attempt appended
function noteStagedAudit(options: any, extendedType: number) {
	const write = options?.write;
	if (
		write &&
		write.stagedAudit !== 'replicable' &&
		(!options.transaction?.isRetry || options.transaction.relogOnRetry)
	)
		write.stagedAudit = extendedType & LOCAL_ONLY ? 'local' : 'replicable';
}
export function removeEntry(store: any, entry: any, options?: any, postCommitTarget?: any) {
	if (!entry) return;
	// before the removal is queued: a reference encoded from then on must cancel the reclamation
	const deleteOldBlobs =
		entry.value && entry.metadataFlags & HAS_BLOBS ? captureBlobReclamation(entry.value) : undefined;
	const removal = store.remove(entry.key, options);
	if (deleteOldBlobs) {
		// Delete the old blobs only once the removal commits. Scheduling the unlink up front
		// (as before) orphaned the blob when the removal didn't actually land — an expiration
		// scan whose transaction is force-committed without this delete, or an aborted/version-
		// conflicted removal — leaving a record that references a now-missing blob and wedges
		// replication on ENOENT. The removal promise resolves when the write commits (false on
		// a conditional-version miss; rejects on abort), so gate the unlink on it. See #1364.
		if (postCommitTarget) {
			(postCommitTarget.postCommitNotifications ??= new Set()).add(deleteOldBlobs);
		} else if (removal && typeof removal.then === 'function') {
			// Swallow rejections (aborted removal) — leave the blob in place in that case.
			removal.then(
				(committed: any) => {
					if (committed !== false) deleteOldBlobs();
				},
				() => {}
			);
		} else {
			// Synchronous (already-durable) removal: delete immediately.
			deleteOldBlobs();
		}
	}
	return removal;
}
