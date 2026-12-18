#pragma once

#include <atomic>
#include <cstddef>
#include <cstdint>
#include <limits>

// The header of a RocksDB primary record as resources/RecordEncoder.ts writes it, big-endian:
// version (float64) at 0, the tag byte at 8, 24 flag bits at 9-11, then one payload per payload flag
// in the order of the offsets below, then the MessagePack body.
// unitTests/resources/recordFilterHeader.test.js reads these declarations and fails when a value differs
// from the TypeScript export of the same name, so keep each on one `inline constexpr` line.
namespace harper::compaction {

// A version that begins with this byte is a time between April 1970 and the year 19809.
inline constexpr uint8_t VERSION_LEADING_BYTE = 0x42;
// ordered-binary begins a symbol key with this byte: Harper's own rows in a table's store. A binary key
// can begin with it too, and is kept with them.
inline constexpr uint8_t SYMBOL_KEY_LEADING_BYTE = 2;
inline constexpr uint8_t ACTION_32_BIT = 14;
inline constexpr uint8_t MSGPACK_NIL = 0xc0;
inline constexpr size_t MIN_ROW_SIZE = 13;

inline constexpr uint32_t INVALIDATED = 0x1;
inline constexpr uint32_t REPLICA = 0x4;
inline constexpr uint32_t EVICTED = 0x8;
inline constexpr uint32_t HAS_EXPIRATION = 0x10;
inline constexpr uint32_t HAS_RESIDENCY_ID = 0x20;
inline constexpr uint32_t HAS_NODE_ID = 0x40;
inline constexpr uint32_t HAS_ADDITIONAL_AUDIT_REFS = 0x80;
inline constexpr uint32_t HAS_STRUCTURE_UPDATE = 0x100;
inline constexpr uint32_t HAS_RESIDENCY_SLOT = 0x200;
inline constexpr uint32_t HAS_BLOBS = 0x2000;
inline constexpr uint32_t LOCAL_ONLY = 0x8000;
inline constexpr uint32_t VERSION_REUSED = 0x10000;
inline constexpr uint32_t FULL_WRITE_HEAD = 0x40000;
inline constexpr uint32_t NULL_RECORD = 0x80000;
inline constexpr uint32_t HAS_REPLICA_DEADLINE = 0x200000;

// A row is removable only while every flag it carries is one of these: removing its key then leaves
// nothing behind. The rest, and any bit a later Harper assigns, keep the row for Harper's own cleanup:
// INVALIDATED and EVICTED rows steer a read to the record's source or owner, a REPLICA is demoted to a
// stub rather than removed (its deadline comes with HAS_REPLICA_DEADLINE), HAS_BLOBS owns files outside
// the database, HAS_ADDITIONAL_AUDIT_REFS can hold a copied delete's boundary or the receipt of a
// replicated write, which replication checks later writes against, and HAS_STRUCTURE_UPDATE belongs to
// audit entries.
inline constexpr uint32_t REMOVABLE_FLAGS = HAS_EXPIRATION | HAS_RESIDENCY_ID | HAS_NODE_ID | HAS_RESIDENCY_SLOT |
	LOCAL_ONLY | VERSION_REUSED | FULL_WRITE_HEAD | NULL_RECORD;
// A removed row's version is a time Harper could have written: from 2017 to a day past the clock.
// Anything else is kept, as a value that only resembles a row would be.
inline constexpr double EARLIEST_REMOVABLE_VERSION = 1483228800000.0;
inline constexpr double VERSION_CLOCK_ALLOWANCE_MS = 86400000.0;
inline constexpr size_t MAX_REMOVABLE_HEADER_SIZE = 12 + 8 + 4 + 2 + 4;
static_assert(!(REMOVABLE_FLAGS & (HAS_REPLICA_DEADLINE | HAS_ADDITIONAL_AUDIT_REFS)),
	"removableAfter steps over neither a replica deadline nor audit references");

// What one table's primary store lets a compaction remove. Compaction threads read it while Harper's
// threads change it, so every field is atomic and a compaction never takes a lock. A call can see one
// field before a change and another after it, so each rule is a single word (off, or its duration) and
// the changes are ones no mix of which removes more than the rules before or after: the stop only turns
// on, and a grace only rises, apart from being turned off.
struct RecordFilterRules {
	// A negative duration turns its rule off.
	std::atomic<double> expirationGraceMs{-1};
	std::atomic<double> tombstoneRetentionMs{-1};
	// One-way: once a thread has seen an index or a source on the table, no thread whose view of the
	// table is older can turn the expiration rule back on.
	std::atomic<bool> expirationStopped{false};
	// The shortest grace any compaction of this process may have used.
	std::atomic<double> lowestGraceMs{std::numeric_limits<double>::infinity()};
};

double removableAfter(void* ctx, const uint8_t* key, size_t keyLength, const uint8_t* value,
	size_t valueLength) noexcept;

} // namespace harper::compaction
