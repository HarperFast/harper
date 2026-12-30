#define NAPI_VERSION 10
#include "binding.h"

#include "record_filter.h"
#include "rocksdb_js_record_filter.h"

#include <cmath>
#include <map>
#include <mutex>
#include <new>
#include <string>
#include <utility>

using namespace harper::compaction;

namespace {

constexpr napi_type_tag FILTER_TAG = {ROCKSDB_JS_RECORD_FILTER_TAG_LOWER, ROCKSDB_JS_RECORD_FILTER_TAG_UPPER};
constexpr double RULE_OFF = -1;

struct RecordFilter {
	rocksdb_js_record_filter_v1 abi;
	RecordFilterRules rules;
};

std::mutex& filtersMutex() {
	static std::mutex& mutex = *new std::mutex;
	return mutex;
}

// One filter per database path and store name for the whole process, never freed: rocksdb-js compares
// the address every thread passes for a column family, and a compaction may call it at any time. The
// struct rocksdb-js reads never changes; only the rules behind its ctx do.
using Filters = std::map<std::pair<std::string, std::string>, RecordFilter*>;

Filters& allFilters() {
	static auto& filters = *new Filters;
	return filters;
}

RecordFilter* internFilter(std::string database, std::string store) {
	const std::lock_guard<std::mutex> lock(filtersMutex());
	RecordFilter*& filter = allFilters()[{std::move(database), std::move(store)}];
	if (!filter) {
		auto* created = new RecordFilter;
		created->abi = {ROCKSDB_JS_RECORD_FILTER_ABI_VERSION, 0, &created->rules, &removableAfter};
		filter = created;
	}
	return filter;
}

bool readString(napi_env env, napi_value value, const char* message, std::string* string) {
	size_t length;
	if (napi_get_value_string_utf8(env, value, nullptr, 0, &length) != napi_ok) {
		napi_throw_type_error(env, nullptr, message);
		return false;
	}
	string->resize(length);
	return napi_get_value_string_utf8(env, value, string->data(), length + 1, &length) == napi_ok;
}

bool readDuration(napi_env env, napi_value value, const char* name, double* duration) {
	napi_valuetype type;
	if (napi_typeof(env, value, &type) != napi_ok) return false;
	if (type == napi_undefined) {
		*duration = RULE_OFF;
		return true;
	}
	double number;
	if (type != napi_number || napi_get_value_double(env, value, &number) != napi_ok || !std::isfinite(number) ||
		number < 0) {
		napi_throw_type_error(env, nullptr, name);
		return false;
	}
	*duration = number;
	return true;
}

napi_value createRecordFilter(napi_env env, napi_callback_info info) {
	size_t argc = 2;
	napi_value argv[2];
	if (napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr) != napi_ok || argc < 2) {
		napi_throw_type_error(env, nullptr, "createRecordFilter takes a database path and a store name");
		return nullptr;
	}
	RecordFilter* filter;
	try {
		std::string database;
		std::string store;
		if (!readString(env, argv[0], "The database path must be a string", &database) ||
			!readString(env, argv[1], "The store name must be a string", &store))
			return nullptr;
		filter = internFilter(std::move(database), std::move(store));
	} catch (const std::bad_alloc&) {
		napi_throw_error(env, nullptr, "Out of memory creating a record filter");
		return nullptr;
	}
	napi_value external;
	if (napi_create_external(env, filter, nullptr, nullptr, &external) != napi_ok ||
		napi_type_tag_object(env, external, &FILTER_TAG) != napi_ok) {
		napi_throw_error(env, nullptr, "Could not create the record filter's external");
		return nullptr;
	}
	return external;
}

const rocksdb_js_record_filter_v1* filterOf(napi_env env, napi_value value) {
	napi_valuetype type;
	bool tagged = false;
	void* data = nullptr;
	if (napi_typeof(env, value, &type) != napi_ok || type != napi_external ||
		napi_check_object_type_tag(env, value, &FILTER_TAG, &tagged) != napi_ok || !tagged ||
		napi_get_value_external(env, value, &data) != napi_ok || !data) {
		napi_throw_type_error(env, nullptr, "Expected a record filter from createRecordFilter");
		return nullptr;
	}
	const auto* filter = static_cast<const rocksdb_js_record_filter_v1*>(data);
	if (filter->abi_version != ROCKSDB_JS_RECORD_FILTER_ABI_VERSION || !filter->removable_after) {
		napi_throw_error(env, nullptr, "Unsupported record filter ABI version");
		return nullptr;
	}
	return filter;
}

napi_value recordFilterAddress(napi_env env, napi_callback_info info) {
	size_t argc = 1;
	napi_value argv[1];
	if (napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr) != napi_ok || argc < 1) {
		napi_throw_type_error(env, nullptr, "Expected a record filter from createRecordFilter");
		return nullptr;
	}
	const auto* filter = filterOf(env, argv[0]);
	if (!filter) return nullptr;
	napi_value address;
	if (napi_create_bigint_uint64(env, reinterpret_cast<uintptr_t>(filter), &address) != napi_ok) return nullptr;
	return address;
}

// Only filters this addon created have RecordFilterRules behind ctx.
RecordFilterRules* rulesOf(napi_env env, napi_value value) {
	const auto* filter = filterOf(env, value);
	if (!filter) return nullptr;
	if (filter->removable_after != &removableAfter) {
		napi_throw_type_error(env, nullptr, "Expected a record filter from createRecordFilter");
		return nullptr;
	}
	return static_cast<RecordFilterRules*>(filter->ctx);
}

napi_value setRecordFilterRules(napi_env env, napi_callback_info info) {
	size_t argc = 3;
	napi_value argv[3];
	if (napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr) != napi_ok || argc < 3) {
		napi_throw_type_error(env, nullptr, "setRecordFilterRules takes a filter, graceMs and retentionMs");
		return nullptr;
	}
	RecordFilterRules* rules = rulesOf(env, argv[0]);
	if (!rules) return nullptr;
	double graceMs;
	double retentionMs;
	if (!readDuration(env, argv[1], "graceMs must be a finite number >= 0", &graceMs) ||
		!readDuration(env, argv[2], "retentionMs must be a finite number >= 0", &retentionMs))
		return nullptr;
	// Serialized with the stop. The grace is only ever longer: a thread still holding an older, shorter
	// eviction time must not shorten what another thread has published, and a shorter one applies from
	// the next start. So the first grace is the shortest any compaction can have read.
	const std::lock_guard<std::mutex> lock(filtersMutex());
	const double current = rules->expirationGraceMs.load();
	if (graceMs > current && !rules->expirationStopped.load()) {
		// current is negative when the rule is first turned on, and again after a reset
		if (current < 0 && graceMs < rules->lowestGraceMs.load()) rules->lowestGraceMs.store(graceMs);
		rules->expirationGraceMs.store(graceMs);
	}
	rules->tombstoneRetentionMs.store(retentionMs);
	return nullptr;
}

napi_value stopRecordFilterExpiration(napi_env env, napi_callback_info info) {
	size_t argc = 1;
	napi_value argv[1];
	if (napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr) != napi_ok || argc < 1) {
		napi_throw_type_error(env, nullptr, "Expected a record filter from createRecordFilter");
		return nullptr;
	}
	RecordFilterRules* rules = rulesOf(env, argv[0]);
	if (!rules) return nullptr;
	const std::lock_guard<std::mutex> lock(filtersMutex());
	rules->expirationStopped.store(true);
	return nullptr;
}

// The filters outlive every handle on a database, and the directory at a path can be replaced by a
// restore: whoever opens it next must not inherit a grace set for the files that were there before.
napi_value resetRecordFilterExpiration(napi_env env, napi_callback_info info) {
	size_t argc = 1;
	napi_value argv[1];
	if (napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr) != napi_ok || argc < 1) {
		napi_throw_type_error(env, nullptr, "The database path must be a string");
		return nullptr;
	}
	try {
		std::string database;
		if (!readString(env, argv[0], "The database path must be a string", &database)) return nullptr;
		const std::lock_guard<std::mutex> lock(filtersMutex());
		Filters& filters = allFilters();
		for (auto entry = filters.lower_bound({database, std::string()});
			entry != filters.end() && entry->first.first == database; ++entry)
			// null where creating the filter ran out of memory
			if (entry->second) entry->second->rules.expirationGraceMs.store(-1);
	} catch (const std::bad_alloc&) {
		napi_throw_error(env, nullptr, "Out of memory resetting record filters");
	}
	return nullptr;
}

bool setDouble(napi_env env, napi_value object, const char* name, double number) {
	napi_value value;
	return napi_create_double(env, number, &value) == napi_ok &&
		napi_set_named_property(env, object, name, value) == napi_ok;
}

napi_value recordFilterRules(napi_env env, napi_callback_info info) {
	size_t argc = 1;
	napi_value argv[1];
	if (napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr) != napi_ok || argc < 1) {
		napi_throw_type_error(env, nullptr, "Expected a record filter from createRecordFilter");
		return nullptr;
	}
	RecordFilterRules* rules = rulesOf(env, argv[0]);
	if (!rules) return nullptr;
	napi_value result;
	napi_value stopped;
	if (napi_create_object(env, &result) != napi_ok ||
		napi_get_boolean(env, rules->expirationStopped.load(), &stopped) != napi_ok ||
		napi_set_named_property(env, result, "expirationStopped", stopped) != napi_ok ||
		!setDouble(env, result, "graceMs", rules->expirationGraceMs.load()) ||
		!setDouble(env, result, "retentionMs", rules->tombstoneRetentionMs.load()) ||
		!setDouble(env, result, "lowestGraceMs", rules->lowestGraceMs.load()))
		return nullptr;
	return result;
}

bool readBytes(napi_env env, napi_value value, const char* message, const uint8_t** bytes, size_t* length) {
	bool isTypedArray = false;
	bool unshared = false;
	napi_typedarray_type type;
	napi_value buffer;
	void* data = nullptr;
	// not over a SharedArrayBuffer: another thread could change the bytes during the decision
	if (napi_is_typedarray(env, value, &isTypedArray) != napi_ok || !isTypedArray ||
		napi_get_typedarray_info(env, value, &type, length, &data, &buffer, nullptr) != napi_ok ||
		type != napi_uint8_array || napi_is_arraybuffer(env, buffer, &unshared) != napi_ok || !unshared) {
		napi_throw_type_error(env, nullptr, message);
		return false;
	}
	*bytes = static_cast<const uint8_t*>(data);
	return true;
}

napi_value recordRemovableAfter(napi_env env, napi_callback_info info) {
	size_t argc = 3;
	napi_value argv[3];
	if (napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr) != napi_ok || argc < 3) {
		napi_throw_type_error(env, nullptr, "recordRemovableAfter takes a filter, a key and a value");
		return nullptr;
	}
	const auto* filter = filterOf(env, argv[0]);
	if (!filter) return nullptr;
	const uint8_t* key;
	const uint8_t* value;
	size_t keyLength;
	size_t valueLength;
	if (!readBytes(env, argv[1], "The key must be a Uint8Array that is not shared", &key, &keyLength)) return nullptr;
	if (!readBytes(env, argv[2], "The value must be a Uint8Array that is not shared", &value, &valueLength))
		return nullptr;
	napi_value deadline;
	if (napi_create_double(env, filter->removable_after(filter->ctx, key, keyLength, value, valueLength), &deadline) !=
		napi_ok)
		return nullptr;
	return deadline;
}

bool setConstant(napi_env env, napi_value object, const char* name, uint32_t constant) {
	napi_value value;
	return napi_create_uint32(env, constant, &value) == napi_ok &&
		napi_set_named_property(env, object, name, value) == napi_ok;
}

bool setFunction(napi_env env, napi_value object, const char* name, napi_callback callback) {
	napi_value function;
	return napi_create_function(env, name, NAPI_AUTO_LENGTH, callback, nullptr, &function) == napi_ok &&
		napi_set_named_property(env, object, name, function) == napi_ok;
}

} // namespace

napi_value InitCompaction(napi_env env, napi_value exports) {
	napi_value header;
	if (napi_create_object(env, &header) != napi_ok) return nullptr;
	const std::pair<const char*, uint32_t> constants[] = {
		{"VERSION_LEADING_BYTE", VERSION_LEADING_BYTE},
		{"SYMBOL_KEY_LEADING_BYTE", SYMBOL_KEY_LEADING_BYTE},
		{"ACTION_32_BIT", ACTION_32_BIT},
		{"MSGPACK_NIL", MSGPACK_NIL},
		{"INVALIDATED", INVALIDATED},
		{"REPLICA", REPLICA},
		{"EVICTED", EVICTED},
		{"HAS_EXPIRATION", HAS_EXPIRATION},
		{"HAS_RESIDENCY_ID", HAS_RESIDENCY_ID},
		{"HAS_NODE_ID", HAS_NODE_ID},
		{"HAS_ADDITIONAL_AUDIT_REFS", HAS_ADDITIONAL_AUDIT_REFS},
		{"HAS_STRUCTURE_UPDATE", HAS_STRUCTURE_UPDATE},
		{"HAS_RESIDENCY_SLOT", HAS_RESIDENCY_SLOT},
		{"HAS_BLOBS", HAS_BLOBS},
		{"LOCAL_ONLY", LOCAL_ONLY},
		{"VERSION_REUSED", VERSION_REUSED},
		{"FULL_WRITE_HEAD", FULL_WRITE_HEAD},
		{"NULL_RECORD", NULL_RECORD},
		{"HAS_REPLICA_DEADLINE", HAS_REPLICA_DEADLINE},
		{"REMOVABLE_FLAGS", REMOVABLE_FLAGS},
	};
	for (const auto& [name, constant] : constants) {
		if (!setConstant(env, header, name, constant)) return nullptr;
	}
	if (!setDouble(env, header, "EARLIEST_REMOVABLE_VERSION", EARLIEST_REMOVABLE_VERSION) ||
		!setDouble(env, header, "VERSION_CLOCK_ALLOWANCE_MS", VERSION_CLOCK_ALLOWANCE_MS))
		return nullptr;
	if (napi_object_freeze(env, header) != napi_ok ||
		napi_set_named_property(env, exports, "recordHeader", header) != napi_ok ||
		!setFunction(env, exports, "createRecordFilter", createRecordFilter) ||
		!setFunction(env, exports, "setRecordFilterRules", setRecordFilterRules) ||
		!setFunction(env, exports, "stopRecordFilterExpiration", stopRecordFilterExpiration) ||
		!setFunction(env, exports, "resetRecordFilterExpiration", resetRecordFilterExpiration) ||
		!setFunction(env, exports, "recordFilterRules", recordFilterRules) ||
		!setFunction(env, exports, "recordFilterAddress", recordFilterAddress) ||
		!setFunction(env, exports, "recordRemovableAfter", recordRemovableAfter))
		return nullptr;
	return exports;
}
