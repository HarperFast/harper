#include "record_filter.h"

#include <bit>
#include <cmath>
#include <cstring>
#include <limits>

#ifdef _MSC_VER
#include <stdlib.h>
#endif

namespace harper::compaction {

namespace {

constexpr double NEVER = std::numeric_limits<double>::infinity();

static_assert(std::endian::native == std::endian::little, "loadFloat64 swaps a big-endian value");

double loadFloat64(const uint8_t* bytes) noexcept {
	uint64_t bits;
	std::memcpy(&bits, bytes, sizeof bits);
#ifdef _MSC_VER
	bits = _byteswap_uint64(bits);
#else
	bits = __builtin_bswap64(bits);
#endif
	double value;
	std::memcpy(&value, &bits, sizeof value);
	return value;
}

// rocksdb-js removes a row only once `deadline` is before its cutoff, which is at most the current time.
// So a version within the allowance of the deadline is within it of the clock for every row that is
// removed, without reading a clock here.
double checkedDeadline(double version, double deadline) noexcept {
	if (!(version >= EARLIEST_REMOVABLE_VERSION) || !(version <= deadline + VERSION_CLOCK_ALLOWANCE_MS)) return NEVER;
	return deadline;
}

} // namespace

double removableAfter(void* ctx, const uint8_t* key, size_t keyLength, const uint8_t* value,
	size_t valueLength) noexcept {
	const auto* rules = static_cast<const RecordFilterRules*>(ctx);
	if (!rules || !value || valueLength < MIN_ROW_SIZE) return NEVER;
	if (!key || keyLength == 0 || key[0] == SYMBOL_KEY_LEADING_BYTE) return NEVER;
	if (value[0] != VERSION_LEADING_BYTE || value[8] != ACTION_32_BIT) return NEVER;
	const uint32_t flags = (uint32_t(value[9]) << 16) | (uint32_t(value[10]) << 8) | value[11];
	if (flags & ~REMOVABLE_FLAGS) return NEVER;
	// most rows: no expiry, and too long to be a deleted record's
	if (!(flags & HAS_EXPIRATION) && valueLength > MAX_REMOVABLE_HEADER_SIZE + 1) return NEVER;
	size_t position = 12;
	if (flags & HAS_EXPIRATION) position += 8;
	if (flags & HAS_RESIDENCY_ID) position += 4;
	if (flags & HAS_RESIDENCY_SLOT) position += 2;
	if (flags & HAS_NODE_ID) position += 4;
	if (position >= valueLength) return NEVER;

	// A rule is read only for a row it could apply to, and once, since it may change during the call.
	// The body, not NULL_RECORD, says whether the row is a deleted record's: rows written before the
	// flag existed have none, and an expiry they carry must not end their retention early. No record's
	// body begins with a nil, so one with more after it is not a row the encoder wrote.
	if (value[position] == MSGPACK_NIL) {
		if (valueLength - position != 1) return NEVER;
		const double retentionMs = rules->tombstoneRetentionMs.load();
		const double version = loadFloat64(value);
		return retentionMs >= 0 ? checkedDeadline(version, version + retentionMs) : NEVER;
	}
	if (!(flags & HAS_EXPIRATION) || (flags & NULL_RECORD)) return NEVER;
	const double expiresAt = loadFloat64(value + 12);
	if (!std::isfinite(expiresAt) || expiresAt < 0 || rules->expirationStopped.load()) return NEVER;
	const double graceMs = rules->expirationGraceMs.load();
	return graceMs >= 0 ? checkedDeadline(loadFloat64(value), expiresAt + graceMs) : NEVER;
}

} // namespace harper::compaction
