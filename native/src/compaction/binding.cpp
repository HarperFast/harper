#define NAPI_VERSION 10
#include "binding.h"

#include "record_filter.h"
#include "rocksdb_js_record_filter.h"

#include <cmath>
#include <cstring>
#include <map>
#include <mutex>
#include <new>
#include <utility>

#ifdef _WIN32
#include <windows.h>
#else
#include <dlfcn.h>
#endif

using namespace harper::compaction;

namespace {

constexpr napi_type_tag FILTER_TAG = {ROCKSDB_JS_RECORD_FILTER_TAG_LOWER, ROCKSDB_JS_RECORD_FILTER_TAG_UPPER};
constexpr double RULE_OFF = -1;

struct RecordFilter {
	rocksdb_js_record_filter_v1 abi;
	RecordFilterRules rules;
};

// Node closes its handle on an addon when the thread that loaded it exits, and a library may unload
// with its last handle. A compaction can outlive every such thread, so the library takes a handle on
// itself that nothing closes.
bool pinLibrary() noexcept {
	static const bool pinned = [] {
#ifdef _WIN32
		HMODULE library;
		return GetModuleHandleExW(GET_MODULE_HANDLE_EX_FLAG_PIN | GET_MODULE_HANDLE_EX_FLAG_FROM_ADDRESS,
			reinterpret_cast<LPCWSTR>(&decideRecord), &library) != 0;
#else
		Dl_info info;
		if (!dladdr(reinterpret_cast<void*>(&decideRecord), &info) || !info.dli_fname) return false;
		// RTLD_NOLOAD: only the image already running, never a file that has replaced it on disk
		return dlopen(info.dli_fname, RTLD_NOW | RTLD_LOCAL | RTLD_NOLOAD | RTLD_NODELETE) != nullptr;
#endif
	}();
	return pinned;
}

uint64_t bitsOf(double value) noexcept {
	uint64_t bits;
	std::memcpy(&bits, &value, sizeof bits);
	return bits;
}

// One filter per distinct rule values for the whole process, never freed: rocksdb-js compares the
// address every thread passes for a column family, and a compaction may call it at any time.
RecordFilter* internFilter(RecordFilterRules rules) {
	static std::mutex& mutex = *new std::mutex;
	static auto& filters = *new std::map<std::pair<uint64_t, uint64_t>, RecordFilter*>;
	const std::lock_guard<std::mutex> lock(mutex);
	RecordFilter*& filter = filters[{bitsOf(rules.expirationGraceMs), bitsOf(rules.tombstoneRetentionMs)}];
	if (!filter) {
		filter = new RecordFilter{{ROCKSDB_JS_RECORD_FILTER_ABI_VERSION, 0, nullptr, &decideRecord}, rules};
		filter->abi.ctx = &filter->rules;
	}
	return filter;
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
	// -0 would intern apart from 0
	*duration = number + 0.0;
	return true;
}

napi_value createRecordFilter(napi_env env, napi_callback_info info) {
	size_t argc = 2;
	napi_value argv[2];
	if (napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr) != napi_ok || argc < 2) {
		napi_throw_type_error(env, nullptr, "createRecordFilter takes graceMs and retentionMs");
		return nullptr;
	}
	RecordFilterRules rules;
	if (!readDuration(env, argv[0], "graceMs must be a finite number >= 0", &rules.expirationGraceMs)) return nullptr;
	if (!readDuration(env, argv[1], "retentionMs must be a finite number >= 0", &rules.tombstoneRetentionMs))
		return nullptr;
	if (rules.expirationGraceMs < 0 && rules.tombstoneRetentionMs < 0) {
		napi_throw_type_error(env, nullptr, "A record filter needs at least one rule");
		return nullptr;
	}
	if (!pinLibrary()) {
		napi_throw_error(env, nullptr, "harper.node could not keep itself loaded for RocksDB compactions");
		return nullptr;
	}
	RecordFilter* filter;
	try {
		filter = internFilter(rules);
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
	if (filter->abi_version != ROCKSDB_JS_RECORD_FILTER_ABI_VERSION || !filter->decide) {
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

napi_value evaluateRecordFilter(napi_env env, napi_callback_info info) {
	size_t argc = 4;
	napi_value argv[4];
	if (napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr) != napi_ok || argc < 4) {
		napi_throw_type_error(env, nullptr, "evaluateRecordFilter takes a filter, a key, a value and a cutoff");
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
	napi_valuetype type;
	double cutoffMs;
	if (napi_typeof(env, argv[3], &type) != napi_ok || type != napi_number ||
		napi_get_value_double(env, argv[3], &cutoffMs) != napi_ok) {
		napi_throw_type_error(env, nullptr, "The cutoff must be a number");
		return nullptr;
	}
	napi_value remove;
	if (napi_get_boolean(env, filter->decide(filter->ctx, key, keyLength, value, valueLength, cutoffMs) == 1,
			&remove) != napi_ok)
		return nullptr;
	return remove;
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
		{"MAX_HEADER_SIZE", MAX_HEADER_SIZE},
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
	if (napi_set_named_property(env, exports, "recordHeader", header) != napi_ok ||
		!setFunction(env, exports, "createRecordFilter", createRecordFilter) ||
		!setFunction(env, exports, "recordFilterAddress", recordFilterAddress) ||
		!setFunction(env, exports, "evaluateRecordFilter", evaluateRecordFilter))
		return nullptr;
	return exports;
}
