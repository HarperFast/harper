#include "record_filter.h"

#include <cmath>
#include <cstring>

namespace harper::compaction {

namespace {

double loadFloat64(const uint8_t* bytes) noexcept {
	uint64_t bits = 0;
	for (int index = 0; index < 8; index++) bits = (bits << 8) | bytes[index];
	double value;
	std::memcpy(&value, &bits, sizeof value);
	return value;
}

bool isTime(double time) noexcept { return std::isfinite(time) && time > 0; }

} // namespace

int decideRecord(void* ctx, const uint8_t*, size_t, const uint8_t* value, size_t valueLength, double cutoffMs) noexcept {
	const auto* rules = static_cast<const RecordFilterRules*>(ctx);
	// version, flag word and one body byte make the shortest row
	if (!rules || !value || valueLength < 13 || !std::isfinite(cutoffMs)) return 0;
	if (value[0] != VERSION_LEADING_BYTE || value[8] != ACTION_32_BIT) return 0;
	const uint32_t flags = (uint32_t(value[9]) << 16) | (uint32_t(value[10]) << 8) | value[11];
	if (flags & ~REMOVABLE_FLAGS) return 0;
	const double version = loadFloat64(value);
	if (!isTime(version)) return 0;

	size_t position = 12;
	double expiresAt = 0;
	if (flags & HAS_EXPIRATION) {
		if (valueLength - position < 8) return 0;
		expiresAt = loadFloat64(value + position);
		position += 8;
	}
	if (flags & HAS_RESIDENCY_ID) position += 4;
	if (flags & HAS_RESIDENCY_SLOT) position += 2;
	if (flags & HAS_NODE_ID) position += 4;
	if (flags & HAS_ADDITIONAL_AUDIT_REFS) {
		if (position >= valueLength) return 0;
		const size_t count = value[position];
		// the encoder sets the flag only with a reference to write
		if (count == 0) return 0;
		position += 1 + count * 12;
	}
	// A row always has a body, and a header the encoder could not have reserved is not a header.
	if (position > MAX_HEADER_SIZE || position >= valueLength) return 0;

	// The body, not NULL_RECORD, says whether the row is a deleted record's: rows written before the
	// flag existed have none, and an expiry they carry must not end their retention early.
	if (valueLength - position == 1 && value[position] == MSGPACK_NIL) {
		return rules->tombstoneRetentionMs >= 0 && version + rules->tombstoneRetentionMs < cutoffMs;
	}
	if (flags & NULL_RECORD) return 0;
	return rules->expirationGraceMs >= 0 && (flags & HAS_EXPIRATION) && isTime(expiresAt) &&
		expiresAt + rules->expirationGraceMs < cutoffMs;
}

} // namespace harper::compaction
