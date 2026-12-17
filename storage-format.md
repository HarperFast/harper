# Audit Entry Storage Format Specification

## Overview

This document describes the binary format used to store audit/transaction log entries in Harper. The format is designed for efficient storage and retrieval of database operation records with support for CRDT operations, replication, and change tracking.

## Primary-record residency metadata

`RecordEncoder.ts` inserts optional primary fields in this order: local timestamp, metadata word, expiration, replica deadline, legacy residency ID, attribute sharding slot, origin node ID, additional audit references, encoded value. `HAS_RESIDENCY_SLOT` (`0x200` in the primary metadata word) adds a two-byte unsigned big-endian slot immediately after the optional four-byte legacy residency ID. Zero is a present slot; absence is `undefined`. The two bytes count toward the reserved-prefix budget before additional audit references are bounded.

The replica deadline flag (`0x200000`) adds an eight-byte big-endian float64 epoch in milliseconds. For RocksDB replicas, the deadline starts at offset 12, or 20 when the row also carries its own expiration.

Only the experimental attribute-slot implementation writes the slot field. Public schemas reject `by` and `slotFrom` pending [harper-pro#1178](https://github.com/HarperFast/harper-pro/issues/1178). Key-derived policies compute the slot from the key and add no primary/audit field or flag. Historical legacy IDs remain decodable but declarative placement ignores them. Default key hashing is FNV-1a 32-bit over the ordered-binary key encoding (offset `2166136261`, multiplier `16777619`, unsigned result modulo the database's fixed slot count).

The persisted table policy retains `slots`, `slotFrom`, and the internal `byAttribute` flag; the optional `by` attribute name selects default attribute hashing and the non-null guard. Explicit expressions remain unchanged strings in catalog/schema metadata. The public directive rename changes no record fields or wire framing.

The primary `0x200` flag and audit `0x200` flag have different meanings. A copy sender must translate metadata, not copy the primary flags directly into an audit entry.

Attribute slots require a decoder that understands the added fields. Downgrade requires a preactivation backup and can lose subsequent writes. Key-derived conversion needs no record rewrite and supports previous-binary rollback with equivalent legacy schema and placement function. Wire fallback strips the new audit fields and sends connection-only residency references; it does not make the old local decoder compatible.

A RocksDB database whose catalog (`__dbis__`) holds `true` under the key `Symbol.for('record-headers')` has this header on every primary value: Harper writes the key on a database before its first table, and `copyDb` on its target. Only such a database opens its primary stores with a compaction filter. `harper.node`'s compaction part reads this header from C++ (`native/src/compaction/record_filter.h`, described in [native/README.md](native/README.md#the-compaction-part)). `unitTests/resources/recordFilterHeader.test.js` compares its constants with the ones here, and `native/test/compaction.test.mts` checks it against rows `RecordEncoder` writes, so a change to the header's layout changes both.

## Primary-record null marker

`NULL_RECORD` (`0x80000` in the primary metadata word) is set on a row whose encoded value is null: a delete's tombstone, a message published to an id that holds no record, an invalidation that keeps no fields. On RocksDB a versioned row starts with its version, whose leading byte is `0x42`, and the word is the big-endian uint32 at value offset 8, so the marker is `length >= 13 && byte[0] == 0x42 && byte[8] == 0x0E && (byte[9] & 0x08)` whatever optional fields follow the word (13 bytes is the shortest such row: version, word, one body byte). It exists for a reader that sees only fixed offsets of the value, such as a compaction filter.

The test holds only for a primary-store row that has that header. A row stored without a version (a version-less record that `copyDb` migrated before it wrote the header on those too, or a raw put) has record bytes at those offsets, which is why the first byte is part of the test. That byte is the decoder's own test for the header and shares its one ambiguity: a version-less classic-structure record with structure id 2, whose first byte is `0x42`. A self-versioned index store writes the same header and is never marked, so the test applies to primary-store column families only.

The record encoder derives the bit from the encoded value on every write (a body of the single byte `0xc0`) and clears it on any other; the decoder removes it from the flags it reports, so no writer sets it and no reader sees it. It states that the value is null, not that the row may be removed: `INVALIDATED`, `REPLICA` and `EVICTED` are in the same word, and retention is the reader's rule. A null row written before the bit existed, or by a build without it, has no marker. A build without it also reports the bit in decoded flags, and a copy sender that mirrors those flags puts it in the audit flag word, where `0x80000` is left unassigned for that reason. LMDB rows carry the bit in the same word; nothing reads it there.

## Transaction Log Entry Structure

Each transaction log entry consists of two parts:

1. **Transaction Log Header** (stored in RocksDB transaction log)
2. **Audit Entry Data** (the binary payload)

### Transaction Log Header (RocksTransactionLogStore)

Located at the beginning of each transaction log entry before the audit entry data:

| Offset | Size    | Field                            | Description                                                                     |
| ------ | ------- | -------------------------------- | ------------------------------------------------------------------------------- |
| 0      | 4 bytes | Structure Version + Header Flags | Lower 24 bits: version number, Upper 8 bits: flags                              |
| 4      | 4 bytes | Previous Residency ID            | Optional, present if `HAS_PREVIOUS_RESIDENCY_ID` (0x40) flag is set             |
| 8/12   | 8 bytes | Previous Version                 | Optional, present if `HAS_PREVIOUS_VERSION` (0x20) flag is set. IEEE 754 double |

**Header Flags:**

- `0x80` - HAS_32_BIT_FLAG (reserved for future use)
- `0x40` - HAS_PREVIOUS_RESIDENCY_ID
- `0x20` - HAS_PREVIOUS_VERSION

## Audit Entry Data Format

The audit entry data follows the transaction log header and contains the actual operation details.

### Structure

| Section                 | Size                   | Description                                             |
| ----------------------- | ---------------------- | ------------------------------------------------------- |
| Previous Local Time     | 0 or 8 bytes           | Optional previous version timestamp                     |
| Action + Flags          | 1, 2, or 4 bytes       | Operation type and extended flags                       |
| Node ID                 | 1, 2, 4, or 5 bytes    | Node identifier (variable-length integer)               |
| Table ID                | 1, 2, 4, or 5 bytes    | Table identifier (variable-length integer)              |
| Record ID Length        | 1, 2, 4, or 5 bytes    | Length of record ID                                     |
| Record ID               | Variable               | Binary-encoded record identifier                        |
| Version                 | 8 bytes                | IEEE 754 double timestamp                               |
| Current Residency ID    | 0, 1, 2, 4, or 5 bytes | Optional, if `HAS_CURRENT_RESIDENCY_ID` flag            |
| Previous Residency ID   | 0, 1, 2, 4, or 5 bytes | Optional, if `HAS_PREVIOUS_RESIDENCY_ID` flag           |
| Current Residency Slot  | 0, 1, 2, or 4 bytes    | Optional unsigned slot, `HAS_CURRENT_RESIDENCY_SLOT`    |
| Previous Residency Slot | 0, 1, 2, or 4 bytes    | Optional old slot, `HAS_PREVIOUS_RESIDENCY_SLOT`        |
| Expiration Time         | 0 or 8 bytes           | Optional, if `HAS_EXPIRATION_EXTENDED_TYPE` flag        |
| Originating Operation   | 0, 1, 2, 4, or 5 bytes | Optional, if `HAS_ORIGINATING_OPERATION` flag           |
| Username Length         | 1 or 2 bytes           | Length of username (0 if no username)                   |
| Username                | Variable               | Binary-encoded username string                          |
| Record Value            | Variable               | Optional, encoded record data (not present for deletes) |

## Field Details

### Previous Local Time (Optional)

- **Present when:** The first byte is `0x42` (66 decimal, which is the first byte of an IEEE 754 double)
- **Format:** 8-byte IEEE 754 double-precision float
- **Purpose:** Stores the previous version timestamp for change tracking
- **Representable range:** `[2^33, 2^49)`. A float64 leads with `0x42` only inside that band, and the
  leading byte is the field's _only_ presence signal, so a value outside it would be written and then
  skipped by every reader, shifting every following field by 8 bytes. The writer therefore rejects an
  unrepresentable value rather than emitting one (harper#2247). Millisecond epoch timestamps sit at
  roughly `2^40.7`, so the band covers every real log position through roughly the year 19800.
- **Cross-version contract:** the same leading-byte test decodes this field in harperdb 4.x and is how
  both versions' replication senders strip it before framing an entry for the wire. It cannot be
  replaced by a header flag without a coordinated change across all of them.
- **Entries written before that rule was enforced** carry an unannounced field. The reader recognizes
  them by a first byte that can begin neither an action nor this field, recovers the following
  offsets, and exposes the entry without the stray prefix. An action's first byte is never `0x42`,
  which is what keeps the two distinguishable.

### Action + Flags

Variable-length integer encoding the operation type and extended type flags.

**Base Action Types (bits 0-3):**

| Value | Name                   | Description                        |
| ----- | ---------------------- | ---------------------------------- |
| 1     | PUT                    | Insert or update a record          |
| 2     | DELETE                 | Delete a record                    |
| 3     | MESSAGE                | Message/event record               |
| 4     | INVALIDATE             | Invalidate a record (CRDT)         |
| 5     | PATCH                  | Partial update (CRDT)              |
| 6     | RELOCATE               | Move record to different residency |
| 7     | STRUCTURES             | Schema/structure change            |
| 11    | REMOTE_SEQUENCE_UPDATE | Remote local time update           |
| 14    | ACTION_32_BIT          | 32-bit action flag                 |
| 15    | ACTION_64_BIT          | 64-bit action flag                 |

**Record Content Flags (bits 4-5):**

| Value     | Name               | Description                     |
| --------- | ------------------ | ------------------------------- |
| 16 (0x10) | HAS_RECORD         | Full record data included       |
| 32 (0x20) | HAS_PARTIAL_RECORD | Partial record data (for CRDTs) |

**Additional Flags (upper bits):**

The extended type must leave the low byte clear (`createAuditEntry` throws on
`extendedType & 0xff`), so no flag below `0x100` exists here. In particular there is no
`HAS_PREVIOUS_VERSION` flag in this word: the previous local time announces itself by its own leading
byte, and it precedes this word, so a reader cannot consult a flag before deciding whether to skip it.

| Value            | Name                         | Description                              |
| ---------------- | ---------------------------- | ---------------------------------------- |
| 256 (0x100)      | HAS_STRUCTURE_UPDATE         | Entry advances the structure set         |
| 512 (0x200)      | HAS_CURRENT_RESIDENCY_ID     | Current residency ID included            |
| 1024 (0x400)     | HAS_PREVIOUS_RESIDENCY_ID    | Previous residency ID included           |
| 2048 (0x800)     | HAS_ORIGINATING_OPERATION    | Originating operation type included      |
| 4096 (0x1000)    | HAS_EXPIRATION_EXTENDED_TYPE | Expiration timestamp included            |
| 8192 (0x2000)    | HAS_BLOBS                    | Binary blob data included                |
| 16384 (0x4000)   | HAS_ADDITIONAL_AUDIT_REFS    | Additional audit references included     |
| 32768 (0x8000)   | LOCAL_ONLY                   | Never forwarded to replication peers     |
| 65536 (0x10000)  | HAS_CURRENT_RESIDENCY_SLOT   | Current attribute-derived slot included  |
| 131072 (0x20000) | HAS_PREVIOUS_RESIDENCY_SLOT  | Previous attribute-derived slot included |

Slot fields follow the two optional residency IDs and precede expiration, using the integer codec below. A changed/deleted attribute slot preserves its previous slot in the audit entry even when no body is present. Values are bounded to `0..65535`; key-derived records never set either slot flag.

### Variable-Length Integer Encoding

Integers (Node ID, Table ID, lengths) use a variable-length encoding scheme:

| First Byte | Total Size | Value Range          | Encoding                    |
| ---------- | ---------- | -------------------- | --------------------------- |
| 0x00-0x7F  | 1 byte     | 0-127                | Direct value                |
| 0x80-0xBF  | 2 bytes    | 128-16,383           | `(uint16 & 0x7FFF)`         |
| 0xC0-0xFE  | 4 bytes    | 16,384-1,073,741,823 | `(uint32 & 0x3FFFFFFF)`     |
| 0xFF       | 5 bytes    | 1,073,741,824+       | Next 4 bytes = uint32 value |

### Record ID and Username Encoding

Both Record ID and Username use a length-prefixed encoding:

**Length Encoding:**

- **1 byte:** If length ≤ 127 (0x7F)
  - Value: direct length
- **2 bytes:** If 128 ≤ length ≤ 16,383 (0x3FFF)
  - Value: `(uint16 & 0x7FFF) | 0x8000`
- **Maximum:** 16,383 bytes

**Data Encoding:**

- Uses `ordered-binary` encoding for proper sorting and comparison
- Binary data follows immediately after length prefix

### Originating Operation

When `HAS_ORIGINATING_OPERATION` flag is set, indicates the SQL operation that created this entry:

| Value | Operation |
| ----- | --------- |
| 1     | insert    |
| 2     | update    |
| 3     | upsert    |

### Record Value

- **Present for:** PUT, MESSAGE, PATCH, INVALIDATE operations
- **Absent for:** DELETE, RELOCATE operations
- **Format:** Binary-encoded using the same encoding as the primary record store
- **Location:** Starts at `decoder.position` after all header fields
- **Size:** Extends to end of entry buffer

## Key Encoding

Transaction log keys are timestamps encoded as IEEE 754 doubles:

- **Format:** 8-byte IEEE 754 double-precision float
- **Value:** Milliseconds since Unix epoch (Date.now())
- **Special Values:**
  - `LAST_TIMESTAMP_PLACEHOLDER`: instructed-write directive; lmdb-js substitutes the timestamp at commit

Keys carry the same representability constraint as the previous local time, and for the same reason:
a numeric key is written as a float64 but read back only when it leads with `0x42`.

## Size Constraints

- **Maximum key/username size:** 16,383 bytes (2-byte length header)
- **Entry header buffer size:** 2,816 bytes (accommodates max key size + large usernames)
- **Total entry size:** Limited by RocksDB/LMDB constraints

## Examples

### Minimal Delete Entry

```
Byte sequence for a delete operation:
[0x02] [0x05] [0x0A] [0x04] [0x61,0x62,0x63,0x64] [64-bit timestamp] [0x00]
 │      │      │      │      │                       │                 │
 │      │      │      │      │                       │                 └─ No username (0 length)
 │      │      │      │      │                       └─ Version timestamp
 │      │      │      │      └─ Record ID: "abcd"
 │      │      │      └─ Record ID length: 4
 │      │      └─ Table ID: 10
 │      └─ Node ID: 5
 └─ Action: DELETE (2)
```

### PUT Entry with Previous Version

```
[0x42,...] [0x11] [0x05] [0x0A] [...] [...] [...] [0x04] [0x75,0x73,0x65,0x72] [...]
 │          │      │      │      │     │     │     │      │                       │
 │          │      │      │      │     │     │     │      │                       └─ Encoded record value
 │          │      │      │      │     │     │     │      └─ Username: "user"
 │          │      │      │      │     │     │     └─ Username length: 4
 │          │      │      │      │     │     └─ Version timestamp
 │          │      │      │      │     └─ Record ID
 │          │      │      │      └─ Record ID length
 │          │      │      └─ Table ID: 10
 │          │      └─ Node ID: 5
 │          └─ Action: PUT (1) | HAS_RECORD (16) = 17
 └─ Previous local time (8-byte double starting with 0x42)
```

## Implementation Notes

1. **Endianness:** All multi-byte integers use big-endian encoding
2. **Buffer Reuse:** Implementation uses a reusable 2,816-byte buffer (`ENTRY_HEADER`) to reduce allocations
3. **Lazy Decoding:** Record IDs, usernames, and values use lazy getters to decode only when accessed
4. **Sorting:** Transaction log entries are naturally sorted by timestamp key
5. **Cleanup:** Old entries are periodically removed based on audit retention policies

## Version History

- **Structure Version:** Stored in lower 24 bits of transaction log header
- **Compatibility:** Readers must understand every present field; the attribute-slot fields are not backward compatible with older local decoders.
