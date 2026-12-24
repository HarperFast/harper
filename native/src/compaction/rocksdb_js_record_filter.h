/* The wire contract between a record-filter provider (harper.node) and @harperfast/rocksdb-js. A
   rocksdb-js release that takes a filter carries its own copy of these declarations. Neither addon
   links against the other: the address of a
   rocksdb_js_record_filter_v1 crosses at runtime inside a tagged JS external, and only raw bytes cross
   the call, since each addon may link its own RocksDB and C++ runtime. Change it only in both
   repositories at once. */
#ifndef ROCKSDB_JS_RECORD_FILTER_H
#define ROCKSDB_JS_RECORD_FILTER_H

#include <stddef.h>
#include <stdint.h>

#define ROCKSDB_JS_RECORD_FILTER_ABI_VERSION 1

typedef struct rocksdb_js_record_filter_v1 {
	uint32_t abi_version; /* = 1 */
	uint32_t reserved;    /* = 0 */
	void* ctx;            /* the provider's rules, which it may change at any time */
	/* Returns the time, in milliseconds since the epoch, after which the value may be removed, or
	   +infinity for a value to keep. rocksdb-js removes the value if and only if the result is finite
	   and less than its snapshot-bounded cutoff for the compaction (min(now, oldest snapshot time)),
	   as a deletion at the value's own sequence number, so that an older version of the key in a lower
	   level stays hidden, and stops serving the removed value from any cache it keeps. Called on RocksDB
	   compaction threads, concurrently: it must be pure and thread-safe, and must not call Node-API, V8
	   or any JS. */
	double (*removable_after)(void* ctx, const uint8_t* key, size_t key_len, const uint8_t* value,
	                          size_t value_len);
} rocksdb_js_record_filter_v1;

/* Node-API type tag on the JS external that carries a rocksdb_js_record_filter_v1* (napi_type_tag_object).
   The struct is immutable once created, and it and its ctx stay valid for the life of the process: the
   provider never frees them, from a finalizer or a cleanup hook either. rocksdb-js keeps the provider's
   module loaded, since Node can unload an addon when the thread that loaded it exits. */
#define ROCKSDB_JS_RECORD_FILTER_TAG_LOWER 0xc5b4cc2dfb36d72dULL
#define ROCKSDB_JS_RECORD_FILTER_TAG_UPPER 0x6f28493c71883458ULL

#endif
