#include "record_filter.h"

#include <cmath>
#include <cstring>
#include <limits>

namespace harper::compaction {

namespace {

constexpr double NEVER = std::numeric_limits<double>::infinity();

double loadFloat64(const uint8_t* bytes) noexcept {
	uint64_t bits = 0;
	for (int index = 0; index < 8; index++) bits = (bits << 8) | bytes[index];
	double value;
	std::memcpy(&value, &bits, sizeof value);
	return value;
}

} // namespace

double removableAfter(void* ctx, const uint8_t* key, size_t keyLength, const uint8_t* value,
	size_t valueLength) noexcept {
	const auto* rules = static_cast<const RecordFilterRules*>(ctx);
	// version, flag word and one body byte make the shortest row
	if (!rules || !value || valueLength < 13) return NEVER;
	if (!key || keyLength == 0 || key[0] == SYMBOL_KEY_LEADING_BYTE) return NEVER;
	if (value[0] != VERSION_LEADING_BYTE || value[8] != ACTION_32_BIT) return NEVER;
	const uint32_t flags = (uint32_t(value[9]) << 16) | (uint32_t(value[10]) << 8) | value[11];
	if (flags & ~REMOVABLE_FLAGS) return NEVER;
	const bool mayExpire = rules->expirationGraceMs >= 0 && (flags & HAS_EXPIRATION);
	// a deleted record's row is a header and one byte
	const bool mayBeDeleted = rules->tombstoneRetentionMs >= 0 && valueLength <= MAX_HEADER_SIZE + 1;
	if (!mayExpire && !mayBeDeleted) return NEVER;

	size_t position = 12;
	double expiresAt = 0;
	if (flags & HAS_EXPIRATION) {
		if (valueLength - position < 8) return NEVER;
		expiresAt = loadFloat64(value + position);
		position += 8;
	}
	if (flags & HAS_RESIDENCY_ID) position += 4;
	if (flags & HAS_RESIDENCY_SLOT) position += 2;
	if (flags & HAS_NODE_ID) position += 4;
	if (flags & HAS_ADDITIONAL_AUDIT_REFS) {
		if (position >= valueLength) return NEVER;
		const size_t count = value[position];
		// the encoder sets the flag only with a reference to write
		if (count == 0) return NEVER;
		position += 1 + count * 12;
	}
	// A row always has a body, and a header the encoder could not have reserved is not a header.
	if (position > MAX_HEADER_SIZE || position >= valueLength) return NEVER;

	// The body, not NULL_RECORD, says whether the row is a deleted record's: rows written before the
	// flag existed have none, and an expiry they carry must not end their retention early. No record's
	// body begins with a nil, so one with more after it is not a row the encoder wrote.
	if (value[position] == MSGPACK_NIL) {
		if (valueLength - position != 1 || !mayBeDeleted) return NEVER;
		return loadFloat64(value) + rules->tombstoneRetentionMs;
	}
	if (!mayExpire || (flags & NULL_RECORD) || !std::isfinite(expiresAt) || expiresAt < 0) return NEVER;
	return expiresAt + rules->expirationGraceMs;
}

} // namespace harper::compaction
