#pragma once

#include <node_api.h>

// Fills `exports` with the uWS binding's functions. Its `init` attaches uWS to the thread's event loop.
napi_value InitUws(napi_env env, napi_value exports);
