/* The wire contract between a record-filter provider (harper.node) and @harperfast/rocksdb-js, which
   carries an identical copy of this file. Neither addon links against the other: the address of a
   rocksdb_js_record_filter_v1 crosses at runtime inside a tagged JS external, and only raw bytes cross
   the call, since each addon may link its own RocksDB and C++ runtime. Change it only in both
   repositories at once, under a new ABI version. */
#ifndef ROCKSDB_JS_RECORD_FILTER_H
#define ROCKSDB_JS_RECORD_FILTER_H

#include <stddef.h>
#include <stdint.h>

#define ROCKSDB_JS_RECORD_FILTER_ABI_VERSION 1

typedef struct rocksdb_js_record_filter_v1 {
	uint32_t abi_version; /* = 1 */
	uint32_t reserved;    /* = 0 */
	void* ctx;            /* the provider's rules */
	/* Returns 1 to remove the value, 0 to keep it. Called on RocksDB compaction threads, concurrently:
	   it must be pure and thread-safe, and must not call Node-API, V8 or any JS. cutoff_ms is the
	   snapshot-bounded "now" rocksdb-js computes per compaction (min(now, oldest snapshot time)).
	   A removal must become a deletion at the value's own sequence number (RocksDB's kRemove), so that
	   an older version of the key in a lower level stays hidden. */
	int (*decide)(void* ctx, const uint8_t* key, size_t key_len, const uint8_t* value, size_t value_len,
	              double cutoff_ms);
} rocksdb_js_record_filter_v1;

/* Node-API type tag on the JS external that carries a rocksdb_js_record_filter_v1* (napi_type_tag_object).
   The struct and its ctx stay valid for the life of the process: the provider never frees them and keeps
   its own code loaded. */
#define ROCKSDB_JS_RECORD_FILTER_TAG_LOWER 0xc5b4cc2dfb36d72dULL
#define ROCKSDB_JS_RECORD_FILTER_TAG_UPPER 0x6f28493c71883458ULL

#endif
