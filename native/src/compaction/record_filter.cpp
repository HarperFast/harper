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

} // namespace

int decideRecord(void* ctx, const uint8_t* key, size_t keyLength, const uint8_t* value, size_t valueLength,
	double cutoffMs) noexcept {
	const auto* rules = static_cast<const RecordFilterRules*>(ctx);
	// version, flag word and one body byte make the shortest row
	if (!rules || !value || valueLength < 13 || !std::isfinite(cutoffMs)) return 0;
	if (!key || keyLength == 0 || key[0] == SYMBOL_KEY_LEADING_BYTE) return 0;
	if (value[0] != VERSION_LEADING_BYTE || value[8] != ACTION_32_BIT) return 0;
	const uint32_t flags = (uint32_t(value[9]) << 16) | (uint32_t(value[10]) << 8) | value[11];
	if (flags & ~REMOVABLE_FLAGS) return 0;
	const bool mayExpire = rules->expirationGraceMs >= 0 && (flags & HAS_EXPIRATION);
	// otherwise only a deleted record is removable, and its row is a header and one byte
	if (!mayExpire && (rules->tombstoneRetentionMs < 0 || valueLength > MAX_HEADER_SIZE + 1)) return 0;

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
	// flag existed have none, and an expiry they carry must not end their retention early. No record's
	// body begins with a nil, so one with more after it is not a row the encoder wrote.
	if (value[position] == MSGPACK_NIL) {
		if (valueLength - position != 1) return 0;
		return rules->tombstoneRetentionMs >= 0 && loadFloat64(value) + rules->tombstoneRetentionMs < cutoffMs;
	}
	if (flags & NULL_RECORD) return 0;
	return mayExpire && std::isfinite(expiresAt) && expiresAt >= 0 && expiresAt + rules->expirationGraceMs < cutoffMs;
}

} // namespace harper::compaction
