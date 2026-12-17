// harper.node: each part of Harper's native code is one property of the module's exports.
#define NAPI_VERSION 10
#include <node_api.h>

#include "uws/binding.h"

NAPI_MODULE_INIT(/* napi_env env, napi_value exports */) {
	napi_value uws;
	if (napi_create_object(env, &uws) != napi_ok || !InitUws(env, uws)) return nullptr;
	if (napi_set_named_property(env, exports, "uws", uws) != napi_ok) return nullptr;
	return exports;
}
