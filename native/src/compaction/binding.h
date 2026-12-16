#pragma once

#include <node_api.h>

// Fills `exports` with the compaction part's functions and its record-header constants.
napi_value InitCompaction(napi_env env, napi_value exports);
