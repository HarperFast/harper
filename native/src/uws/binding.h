#pragma once

#include <node_api.h>

// Fills `exports` with the uWS binding's functions; at most once per thread.
napi_value InitUws(napi_env env, napi_value exports);
