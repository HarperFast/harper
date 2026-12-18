// JavaScript owns every per-request object. Native code hands JS plain numeric handles
// (slot + generation packed into a double) and validates the generation on every call, so a stale
// handle throws instead of touching a reused slot. The only napi_refs are the long-lived dispatch
// functions and one per onData registration (body chunks can arrive after the response completed).

// Node-API 10 (Node 22.14+): references to strings, interned property-key strings.
#define NAPI_VERSION 10
#include <node_api.h>
#include <uv.h>

#include "App.h"
#include "binding.h"

extern "C" void us_internal_free_closed_sockets(struct us_loop_t *loop);
extern "C" int uws_context_has_sockets(struct us_socket_context_t *context);

#include <algorithm>
#include <array>
#include <cmath>
#include <cstdint>
#include <cstring>
#include <memory>
#include <optional>
#include <string>
#include <string_view>
#include <type_traits>
#include <vector>

namespace {

using Res = uWS::HttpResponse<false>;

struct WsData {
	uint32_t slot;
	uint32_t gen;
};
using Ws = uWS::WebSocket<false, true, WsData>;

constexpr uint32_t SLOT_BITS = 24;
constexpr uint32_t SLOT_MASK = (1u << SLOT_BITS) - 1;
// gen * 2^24 + slot stays below 2^53. A slot whose generation reaches GEN_MASK is retired rather than
// wrapped, so a handle that outlived its response can never name a later one.
constexpr uint32_t GEN_MASK = (1u << 29) - 1;
constexpr double MAX_SAFE_INTEGER = 9007199254740991.0;
constexpr uint32_t NO_SLOT = UINT32_MAX;

struct ResSlot {
	Res *res = nullptr;
	uint32_t gen = 0;
	us_socket_context_t *upgradeContext = nullptr;
	// The Content-Length a short tryEnd sent. uWebSockets completes the response only once tryEnd
	// writes exactly that many bytes, so until then nothing else may write or end it.
	uintmax_t partialTotal = 0;
	// The response completed while its request's body was still arriving: until the body ends, its handle
	// still pauses, resumes and closes the connection's read, and does nothing else.
	bool completed = false;
};
struct WsSlot {
	Ws *ws = nullptr;
	uint32_t gen = 0;
};

enum Hook {
	H_REQUEST,		  // (routeId, h)
	H_REQUEST_BATCH,  // (routeId, h, method, url, query, headers[], remoteAddress)
	H_ABORTED,		  // (h)
	H_WRITABLE,		  // (h, offset) -> bool
	H_WS_UPGRADE,	  // (routeId, h, context)
	H_WS_OPEN,		  // (routeId, wh)
	H_WS_MESSAGE,	  // (wh, arrayBuffer, isBinary)
	H_WS_DRAIN,		  // (wh)
	H_WS_CLOSE,		  // (wh, code, arrayBuffer)
	H_COUNT
};

// uSockets frees a closed listen socket on the next loop iteration, so JavaScript holds an id that
// is looked up here, and closing the socket or its app removes it.
struct Listener {
	uint64_t id;
	uint32_t app;
	us_listen_socket_t *socket;
};

constexpr napi_type_tag LISTEN_SOCKET_TAG = {0x7f3c1e5a9b2d4c61, 0x8e0a6b9d2f4c7a13};
constexpr napi_type_tag UPGRADE_CONTEXT_TAG = {0x2b9e4d7a1c6f3e85, 0x5d1a8c3f7e2b9046};
static_assert(sizeof(void *) == 8, "externals carry 64-bit ids in their data pointer");

struct State {
	napi_env env = nullptr;
	napi_ref hooks[H_COUNT] = {};
	std::vector<ResSlot> res;
	std::vector<uint32_t> resFree;
	std::vector<WsSlot> ws;
	std::vector<uint32_t> wsFree;
	std::vector<std::unique_ptr<uWS::App>> apps;
	std::vector<uint32_t> appFree;
	// The socket contexts each app has accepted connections on: its HTTP context, once it listens,
	// and each WebSocket context, once it upgrades.
	std::vector<std::vector<us_socket_context_t *>> appContexts;
	char upgradeAddress[16] = {};
	int upgradeAddressLength = 0;
	std::vector<Listener> listeners;
	uint64_t nextListenerId = 1;
	uWS::HttpRequest *currentReq = nullptr;
	// The response of currentReq, until it upgrades
	Res *currentRes = nullptr;
	// uWebSockets walks an app's routes until the route handler returns, and the promise reactions a
	// hook queues run before the hook returns, so a route added from either would change that walk.
	int routing = 0;
	bool tearingDown = false;
	std::vector<char> scratch = std::vector<char>(64 * 1024);
};

thread_local State *S = nullptr;


inline double packHandle(uint32_t slot, uint32_t gen) { return (double)gen * (double)(1u << SLOT_BITS) + (double)slot; }

// Converting a double outside uint64_t's range is undefined, and bits above the packed range would
// be dropped, so a handle must be an integer no larger than the largest packed one, 2^53 - 1.
inline bool unpackHandle(napi_env env, napi_value value, uint32_t &slot, uint32_t &gen) {
	double h;
	if (!value || napi_get_value_double(env, value, &h) != napi_ok) return false;
	if (!(h >= 0 && h <= MAX_SAFE_INTEGER) || h != std::floor(h)) return false;
	uint64_t packed = (uint64_t)h;
	slot = (uint32_t)(packed & SLOT_MASK);
	gen = (uint32_t)(packed >> SLOT_BITS);
	return true;
}

uint32_t allocRes(Res *res, uint32_t &gen) {
	uint32_t slot;
	if (!S->resFree.empty()) {
		slot = S->resFree.back();
		S->resFree.pop_back();
	} else {
		if (S->res.size() > SLOT_MASK) return NO_SLOT;
		slot = (uint32_t)S->res.size();
		S->res.push_back({});
	}
	S->res[slot].res = res;
	gen = S->res[slot].gen;
	return slot;
}

void freeRes(uint32_t slot) {
	if (slot >= S->res.size()) return;
	ResSlot &s = S->res[slot];
	if (!s.res) return;
	s.res = nullptr;
	s.upgradeContext = nullptr;
	s.partialTotal = 0;
	s.completed = false;
	if (s.gen == GEN_MASK) return;
	s.gen++;
	S->resFree.push_back(slot);
}

uint32_t allocWs(Ws *ws, uint32_t &gen) {
	uint32_t slot;
	if (!S->wsFree.empty()) {
		slot = S->wsFree.back();
		S->wsFree.pop_back();
	} else {
		if (S->ws.size() > SLOT_MASK) return NO_SLOT;
		slot = (uint32_t)S->ws.size();
		S->ws.push_back({});
	}
	S->ws[slot].ws = ws;
	gen = S->ws[slot].gen;
	return slot;
}

void freeWs(uint32_t slot) {
	if (slot >= S->ws.size()) return;
	WsSlot &s = S->ws[slot];
	if (!s.ws) return;
	s.ws = nullptr;
	if (s.gen == GEN_MASK) return;
	s.gen++;
	S->wsFree.push_back(slot);
}

void throwError(napi_env env, const char *msg) { napi_throw_error(env, nullptr, msg); }

// Call into JS from the event loop (not from inside a JS call): MakeCallback semantics, so
// microtasks and nextTicks drain afterwards, exactly as uWS.js's CallJS does.
napi_value callHook(Hook hook, size_t argc, const napi_value *argv) {
	napi_env env = S->env;
	napi_value fn, global, result = nullptr;
	napi_get_reference_value(env, S->hooks[hook], &fn);
	napi_get_global(env, &global);
	napi_status st = napi_make_callback(env, nullptr, global, fn, argc, argv, &result);
	if (st == napi_pending_exception) {
		napi_value err;
		napi_get_and_clear_last_exception(env, &err);
		napi_fatal_exception(env, err);
		return nullptr;
	}
	return result;
}

// Binary data is borrowed in place and strings are copied into the call's scratch, so a view lives
// only as long as its argument and its ScratchScope.
struct Bytes {
	std::string_view view;
	bool ok = true;
};

// Strings read in a scope, including any that overflow the fixed scratch buffer, are freed when it
// ends; nested scopes stack above their caller's allocations.
struct ScratchScope {
	size_t savedOffset;
	size_t savedOverflow;
	static inline thread_local size_t offset = 0;
	static inline thread_local std::vector<std::unique_ptr<char[]>> overflow;
	ScratchScope() : savedOffset(offset), savedOverflow(overflow.size()) {}
	~ScratchScope() {
		offset = savedOffset;
		overflow.resize(savedOverflow);
	}
};

char *scratchAlloc(size_t n) {
	size_t &off = ScratchScope::offset;
	if (off + n <= S->scratch.size()) {
		char *p = S->scratch.data() + off;
		off += n;
		return p;
	}
	std::unique_ptr<char[]> buffer(new char[n]);
	char *p = buffer.get();
	ScratchScope::overflow.push_back(std::move(buffer));
	return p;
}

// The copy stops before a character that does not fit, and a UTF-8 character is at most four bytes,
// so a copy that leaves room for four more bytes holds the whole string.
constexpr size_t MAX_UTF8_CHAR = 4;

Bytes readString(napi_env env, napi_value value) {
	Bytes b;
	size_t avail = S->scratch.size() - ScratchScope::offset;
	if (avail > MAX_UTF8_CHAR) {
		char *dst = S->scratch.data() + ScratchScope::offset;
		size_t copied = 0;
		napi_get_value_string_utf8(env, value, dst, avail, &copied);
		if (copied + MAX_UTF8_CHAR < avail) {
			ScratchScope::offset += copied;
			b.view = {dst, copied};
			return b;
		}
	}
	size_t length = 0;
	napi_get_value_string_utf8(env, value, nullptr, 0, &length);
	char *dst = scratchAlloc(length + 1);
	size_t copied = 0;
	napi_get_value_string_utf8(env, value, dst, length + 1, &copied);
	b.view = {dst, copied};
	return b;
}

// Node-API enum values are ABI-stable, so a build on headers that predate Float16Array still
// recognises one by the value newer headers give napi_float16_array.
constexpr int FLOAT16_ARRAY = 11;
#ifdef NODE_API_HAS_FLOAT16_ARRAY
static_assert(napi_float16_array == FLOAT16_ARRAY, "napi_float16_array is 11");
#endif
// Seeds the type output, which Node 24 before 24.13.1 leaves unwritten for a Float16Array. It names
// no type but lies in the enum's range of values, 0 to 15, so reading it back is defined.
constexpr napi_typedarray_type UNREPORTED_TYPE = static_cast<napi_typedarray_type>(15);

Bytes readBytesOfType(napi_env env, napi_value jsValue, napi_valuetype valueType, bool allowUndefined) {
	Bytes b;
	if (valueType == napi_string) return readString(env, jsValue);
	if (valueType == napi_undefined && allowUndefined) return b;
	if (valueType != napi_object) {
		b.ok = false;
		throwError(env, "Text and data can only be passed by String, ArrayBuffer or ArrayBufferView.");
		return b;
	}
	bool isTyped = false;
	napi_is_typedarray(env, jsValue, &isTyped);
	if (isTyped) {
		napi_typedarray_type type = UNREPORTED_TYPE;
		size_t length = 0;
		void *data = nullptr;
		if (napi_get_typedarray_info(env, jsValue, &type, &length, &data, nullptr, nullptr) != napi_ok) type = UNREPORTED_TYPE;
		size_t elem = 0;
		switch ((int)type) {
			case napi_int8_array:
			case napi_uint8_array:
			case napi_uint8_clamped_array:
				elem = 1;
				break;
			case napi_int16_array:
			case napi_uint16_array:
			case FLOAT16_ARRAY:
				elem = 2;
				break;
			case napi_int32_array:
			case napi_uint32_array:
			case napi_float32_array:
				elem = 4;
				break;
			case napi_float64_array:
			case napi_bigint64_array:
			case napi_biguint64_array:
				elem = 8;
				break;
			default:
				b.ok = false;
				napi_throw_type_error(env, nullptr, "Unsupported typed array type");
				return b;
		}
		b.view = {(const char *)data, length * elem};
		return b;
	}
	bool isAb = false;
	napi_is_arraybuffer(env, jsValue, &isAb);
	if (isAb) {
		void *data;
		size_t length;
		napi_get_arraybuffer_info(env, jsValue, &data, &length);
		b.view = {(const char *)data, length};
		return b;
	}
	bool isDv = false;
	napi_is_dataview(env, jsValue, &isDv);
	if (isDv) {
		size_t length;
		void *data;
		napi_get_dataview_info(env, jsValue, &length, &data, nullptr, nullptr);
		b.view = {(const char *)data, length};
		return b;
	}
	b.ok = false;
	throwError(env, "Text and data can only be passed by String, ArrayBuffer or ArrayBufferView.");
	return b;
}

Bytes readBytes(napi_env env, napi_value jsValue, bool allowUndefined = true) {
	napi_valuetype valueType = napi_undefined;
	if (jsValue) napi_typeof(env, jsValue, &valueType);
	return readBytesOfType(env, jsValue, valueType, allowUndefined);
}

inline napi_value str(napi_env env, std::string_view s) {
	napi_value value;
	napi_create_string_utf8(env, s.empty() ? "" : s.data(), s.length(), &value);
	return value;
}

inline napi_value latin1(napi_env env, std::string_view s) {
	napi_value value;
	napi_create_string_latin1(env, s.empty() ? "" : s.data(), s.length(), &value);
	return value;
}

inline napi_value num(napi_env env, double d) {
	napi_value value;
	napi_create_double(env, d, &value);
	return value;
}

inline napi_value boolean(napi_env env, bool b) {
	napi_value value;
	napi_get_boolean(env, b, &value);
	return value;
}

inline napi_value undef(napi_env env) {
	napi_value value;
	napi_get_undefined(env, &value);
	return value;
}

// Callback payloads are copied too: ArrayBuffer.prototype.transfer() moves even an external backing
// store into a new buffer that detaching the original cannot reach, so a view of uWebSockets'
// receive memory could outlive the callback. Null when the runtime refuses, as a stopping worker's
// does without writing either output; a caller then skips its callback.
napi_value copyBytes(napi_env env, std::string_view data) {
	napi_value value;
	void *dst;
	if (napi_create_arraybuffer(env, data.length(), &dst, &value) != napi_ok) return nullptr;
	if (!data.empty()) memcpy(dst, data.data(), data.length());
	return value;
}

struct JsRef {
	napi_ref ref = nullptr;
	JsRef(napi_env env, napi_value fn) {
		if (napi_create_reference(env, fn, 1, &ref) != napi_ok) ref = nullptr;
	}
	JsRef(JsRef &&o) noexcept : ref(o.ref) { o.ref = nullptr; }
	JsRef(const JsRef &) = delete;
	JsRef &operator=(const JsRef &) = delete;
	~JsRef() {
		if (ref && S) napi_delete_reference(S->env, ref);
	}
};

template <typename T, size_t N> struct SmallVector {
	static_assert(std::is_trivial_v<T>, "an element type with a constructor would initialize the whole inline buffer per call");
	std::array<T, N> local;
	std::vector<T> heap;
	size_t count = 0;
	void push_back(const T &value) {
		if (count < N) {
			local[count] = value;
		} else {
			if (count == N) heap.assign(local.begin(), local.end());
			heap.push_back(value);
		}
		count++;
	}
	T &operator[](size_t i) { return count <= N ? local[i] : heap[i]; }
};

constexpr const char *HEADERS_SHAPE = "headers must be a flat [name, value, ...] array";

bool requireFunction(napi_env env, napi_value value, const char *message) {
	napi_valuetype type = napi_undefined;
	if (value) napi_typeof(env, value, &type);
	if (type == napi_function) return true;
	napi_throw_type_error(env, nullptr, message);
	return false;
}

inline bool isUndefined(napi_env env, napi_value value) {
	napi_valuetype type = napi_undefined;
	if (value) napi_typeof(env, value, &type);
	return type == napi_undefined;
}

template <size_t N> struct Args {
	napi_value argv[N];
	size_t argc = N;
	napi_value self;
	Args(napi_env env, napi_callback_info info) { napi_get_cb_info(env, info, &argc, argv, &self, nullptr); }
	napi_value operator[](size_t i) const { return i < argc ? argv[i] : nullptr; }
};

inline double getNumber(napi_env env, napi_value value) {
	double d = 0;
	if (value) napi_get_value_double(env, value, &d);
	return d;
}

// JavaScript truthiness, as uWebSockets.js reads these flags with BooleanValue.
inline bool getBool(napi_env env, napi_value value) {
	bool b = false;
	if (value && napi_get_value_bool(env, value, &b) != napi_ok) {
		napi_value coerced;
		if (napi_coerce_to_bool(env, value, &coerced) == napi_ok) napi_get_value_bool(env, coerced, &b);
	}
	return b;
}

inline void readFlagOption(napi_env env, napi_value value, bool &flag) {
	napi_valuetype type = napi_undefined;
	if (value) napi_typeof(env, value, &type);
	if (type != napi_undefined) flag = getBool(env, value);
}

constexpr const char *RESPONSE_GONE =
	"uWS.HttpResponse must not be accessed after uWS.HttpResponse.onAborted callback, or after a successful response.";

// readOnly accepts a completed response whose body is still arriving (ResSlot::completed).
Res *resFromHandle(napi_env env, napi_value h, uint32_t *slotOut = nullptr, bool readOnly = false) {
	uint32_t slot, gen;
	if (!unpackHandle(env, h, slot, gen) || slot >= S->res.size() || S->res[slot].gen != gen || !S->res[slot].res ||
		(S->res[slot].completed && !readOnly)) {
		throwError(env, RESPONSE_GONE);
		return nullptr;
	}
	if (slotOut) *slotOut = slot;
	return S->res[slot].res;
}

// A response is completing: its handle retires, unless its request's body is still arriving, whose read it
// keeps controlling until the body ends.
void completeRes(uint32_t slot, Res *res) {
	if (res->isReceivingBody()) S->res[slot].completed = true;
	else freeRes(slot);
}

Ws *wsFromHandle(napi_env env, napi_value h) {
	uint32_t slot, gen;
	if (!unpackHandle(env, h, slot, gen) || slot >= S->ws.size() || S->ws[slot].gen != gen || !S->ws[slot].ws) {
		napi_throw_error(env, "ERR_UWS_WEBSOCKET_CLOSED", "Invalid access of closed uWS.WebSocket/SSLWebSocket.");
		return nullptr;
	}
	return S->ws[slot].ws;
}

uWS::App *appFromId(napi_env env, napi_value value, uint32_t &id) {
	double d;
	if (!value || napi_get_value_double(env, value, &d) != napi_ok || !(d >= 0 && d < S->apps.size()) || d != std::floor(d) ||
		!S->apps[(size_t)d]) {
		throwError(env, "Invalid app");
		return nullptr;
	}
	id = (uint32_t)d;
	return S->apps[id].get();
}

// Every response gets one before JavaScript runs: uWebSockets terminates the process when a handler
// returns without responding or attaching an abort handler (HttpContext's request handler).
void installAbortHandler(Res *res, uint32_t slot, uint32_t gen) {
	res->onAborted([slot, gen]() {
		// A slot retired at the last generation keeps it, with no response.
		if (slot >= S->res.size() || S->res[slot].gen != gen || !S->res[slot].res) return;
		freeRes(slot);
		if (S->tearingDown) return;
		napi_env env = S->env;
		napi_handle_scope scope;
		napi_open_handle_scope(env, &scope);
		napi_value argv[1] = {num(env, packHandle(slot, gen))};
		callHook(H_ABORTED, 1, argv);
		napi_close_handle_scope(env, scope);
	});
}

struct CommonHeaderNames {
	napi_ref refs[32] = {};
	std::string_view names[32];
	size_t count = 0;
};
thread_local CommonHeaderNames commonNames;

const char *COMMON_HEADER_NAMES[] = {"host", "user-agent", "accept", "accept-encoding", "accept-language", "authorization",
	"cache-control", "connection", "content-length", "content-type", "cookie", "if-modified-since", "if-none-match",
	"origin", "referer", "x-forwarded-for", "x-forwarded-proto", "pragma", "upgrade", "sec-websocket-key",
	"sec-websocket-version", "sec-websocket-extensions", "sec-websocket-protocol", "te", "x-request-id"};

void initCommonNames(napi_env env) {
	for (const char *n : COMMON_HEADER_NAMES) {
		if (commonNames.count >= 32) break;
		napi_value s;
		node_api_create_property_key_latin1(env, n, NAPI_AUTO_LENGTH, &s);
		napi_create_reference(env, s, 1, &commonNames.refs[commonNames.count]);
		commonNames.names[commonNames.count] = n;
		commonNames.count++;
	}
}

inline napi_value headerName(napi_env env, std::string_view name) {
	for (size_t i = 0; i < commonNames.count; i++) {
		if (commonNames.names[i].length() == name.length() && memcmp(commonNames.names[i].data(), name.data(), name.length()) == 0) {
			napi_value value;
			napi_get_reference_value(env, commonNames.refs[i], &value);
			return value;
		}
	}
	return latin1(env, name);
}

napi_value headersArray(napi_env env, uWS::HttpRequest *req) {
	uint32_t n = 0;
	for ([[maybe_unused]] auto header : *req) n += 2;
	napi_value arr;
	napi_create_array_with_length(env, n, &arr);
	uint32_t i = 0;
	for (auto [name, value] : *req) {
		napi_set_element(env, arr, i++, headerName(env, name));
		napi_set_element(env, arr, i++, str(env, value));
	}
	return arr;
}

// One string, "name\0value\0name\0value", for JS to split: a single string creation per request.
napi_value headersBlock(napi_env env, uWS::HttpRequest *req) {
	ScratchScope scope;
	size_t total = 0;
	for (auto p : *req) total += p.first.length() + p.second.length() + 2;
	char *buf = scratchAlloc(total ? total : 1);
	size_t off = 0;
	for (auto p : *req) {
		memcpy(buf + off, p.first.data(), p.first.length());
		off += p.first.length();
		buf[off++] = 0;
		memcpy(buf + off, p.second.data(), p.second.length());
		off += p.second.length();
		buf[off++] = 0;
	}
	if (off) off--;
	return str(env, {buf, off});
}


enum RouteMode { MODE_COMPAT = 0, MODE_BATCH_ARRAY = 1, MODE_BATCH_BLOCK = 2 };

void refuse(Res *res) {
	res->writeStatus("503 Service Unavailable");
	res->end({}, true);
}

// A handler or callback that threw, or a handler never called, leaves nothing to finish its response,
// and a pending response with nothing left to send or receive has no deadline: close it, which runs its
// abort handler.
void closeUnfinished(Res *res, uint32_t slot, uint32_t gen) {
	// A slot retired at the last generation keeps that generation with no response.
	if (res && S->res[slot].gen == gen && S->res[slot].res == res) res->close();
}

struct RoutingScope {
	RoutingScope() { S->routing++; }
	~RoutingScope() { S->routing--; }
};

bool refuseRouteWhileRouting(napi_env env) {
	if (!S->routing) return false;
	throwError(env, "uWS.App cannot add a route while uWebSockets dispatches a request; add it from a later event loop turn");
	return true;
}

void dispatchRequest(uint32_t routeId, int mode, bool includeAddress, Res *res, uWS::HttpRequest *req) {
	RoutingScope routing;
	napi_env env = S->env;
	uint32_t gen;
	uint32_t slot = allocRes(res, gen);
	if (slot == NO_SLOT) {
		refuse(res);
		return;
	}
	installAbortHandler(res, slot, gen);
	napi_handle_scope scope;
	napi_open_handle_scope(env, &scope);
	napi_value h = num(env, packHandle(slot, gen));
	if (mode == MODE_COMPAT) {
		napi_value argv[2] = {num(env, routeId), h};
		S->currentReq = req;
		S->currentRes = res;
		if (!callHook(H_REQUEST, 2, argv)) closeUnfinished(res, slot, gen);
		S->currentReq = nullptr;
		S->currentRes = nullptr;
	} else {
		std::string_view query = req->getQuery();
		napi_value addr = includeAddress ? copyBytes(env, res->getRemoteAddress()) : undef(env);
		napi_value argv[7] = {num(env, routeId), h, latin1(env, req->getCaseSensitiveMethod()), str(env, req->getUrl()),
			query.data() ? str(env, query) : undef(env),
			mode == MODE_BATCH_ARRAY ? headersArray(env, req) : headersBlock(env, req), addr};
		if (!addr || !callHook(H_REQUEST_BATCH, 7, argv)) closeUnfinished(res, slot, gen);
	}
	napi_close_handle_scope(env, scope);
}


napi_value Init(napi_env env, napi_callback_info info) {
	Args<1> a(env, info);
	static const char *names[H_COUNT] = {"request", "requestBatch", "aborted", "writable", "wsUpgrade", "wsOpen", "wsMessage", "wsDrain", "wsClose"};
	for (int i = 0; i < H_COUNT; i++) {
		napi_value fn;
		napi_get_named_property(env, a[0], names[i], &fn);
		if (S->hooks[i]) napi_delete_reference(env, S->hooks[i]);
		napi_create_reference(env, fn, 1, &S->hooks[i]);
	}
	return nullptr;
}

void addContext(uint32_t appId, us_socket_context_t *context) {
	std::vector<us_socket_context_t *> &contexts = S->appContexts[appId];
	if (std::find(contexts.begin(), contexts.end(), context) == contexts.end()) contexts.push_back(context);
}

// A connection's setConnectionData value is a reference it holds until it closes or upgrades.
void releaseConnectionValue(void *value) {
	if (S) napi_delete_reference(S->env, (napi_ref)value);
}

napi_value AppCreate(napi_env env, napi_callback_info info) {
	Args<1> a(env, info);
	bool proxyProtocol = getBool(env, a[0]);
	size_t id;
	if (S->appFree.empty()) {
		id = S->apps.size();
		S->apps.push_back(std::make_unique<uWS::App>());
		S->appContexts.emplace_back();
	} else {
		id = S->appFree.back();
		S->appFree.pop_back();
		S->apps[id] = std::make_unique<uWS::App>();
	}
	if (proxyProtocol) S->apps[id]->acceptProxyProtocol();
	S->apps[id]->onConnectionDataRelease(releaseConnectionValue);
	return num(env, (double)id);
}

bool readInteger(napi_env env, napi_value value, const char *name, double min, double max, double &out);

napi_value AppReceiveDeadlines(napi_env env, napi_callback_info info) {
	Args<4> a(env, info);
	uint32_t appId;
	uWS::App *app = appFromId(env, a[0], appId);
	if (!app) return nullptr;
	double keepAlive, headers, request;
	if (!readInteger(env, a[1], "keepAliveTimeout", 0, MAX_SAFE_INTEGER, keepAlive) ||
		!readInteger(env, a[2], "headersTimeout", 0, MAX_SAFE_INTEGER, headers) ||
		!readInteger(env, a[3], "requestTimeout", 0, MAX_SAFE_INTEGER, request))
		return nullptr;
	app->receiveDeadlines((uint64_t)keepAlive, (uint64_t)headers, (uint64_t)request);
	return nullptr;
}

napi_value AppRoute(napi_env env, napi_callback_info info) {
	Args<6> a(env, info);
	uint32_t appId;
	uWS::App *app = appFromId(env, a[0], appId);
	if (!app || refuseRouteWhileRouting(env)) return nullptr;
	int method = (int)getNumber(env, a[1]);
	ScratchScope scope;
	Bytes pattern = readBytes(env, a[2]);
	if (!pattern.ok) return nullptr;
	uint32_t routeId = (uint32_t)getNumber(env, a[3]);
	int mode = (int)getNumber(env, a[4]);
	bool includeAddress = getBool(env, a[5]);
	auto handler = [routeId, mode, includeAddress](Res *res, uWS::HttpRequest *req) { dispatchRequest(routeId, mode, includeAddress, res, req); };
	std::string p(pattern.view);
	switch (method) {
		case 0: app->get(p, std::move(handler)); break;
		case 1: app->post(p, std::move(handler)); break;
		case 2: app->options(p, std::move(handler)); break;
		case 3: app->del(p, std::move(handler)); break;
		case 4: app->patch(p, std::move(handler)); break;
		case 5: app->put(p, std::move(handler)); break;
		case 6: app->head(p, std::move(handler)); break;
		case 7: app->connect(p, std::move(handler)); break;
		case 8: app->trace(p, std::move(handler)); break;
		default: app->any(p, std::move(handler)); break;
	}
	return nullptr;
}

// Narrowing a double that is not an integer in range is undefined, so a numeric argument must be one.
bool readInteger(napi_env env, napi_value value, const char *name, double min, double max, double &out) {
	napi_valuetype type = napi_undefined;
	if (value) napi_typeof(env, value, &type);
	double d = NAN;
	if (type == napi_number) napi_get_value_double(env, value, &d);
	if (!(d >= min && d <= max) || d != std::floor(d)) {
		char message[160];
		snprintf(message, sizeof(message), "%s must be an integer from %.0f to %.0f", name, min, max);
		napi_throw_range_error(env, nullptr, message);
		return false;
	}
	out = d;
	return true;
}


// An omitted option keeps uWebSockets' default. Anything else must be 0 or an integer from
// minNonZero to max: narrowing an arbitrary double is undefined, and uWebSockets calls std::terminate
// for an idle timeout from 1 to 7 seconds or over 960.
bool readIntegerOption(napi_env env, napi_value value, const char *name, uint32_t minNonZero, uint32_t max, unsigned int &out) {
	napi_valuetype type = napi_undefined;
	if (value) napi_typeof(env, value, &type);
	if (type == napi_undefined || type == napi_null) return true;
	double d = -1;
	if (type == napi_number) napi_get_value_double(env, value, &d);
	if (d != std::floor(d) || !(d == 0 || (d >= minNonZero && d <= max))) {
		std::string message = std::string(name) + (minNonZero > 1 ? " must be 0 or an integer from " + std::to_string(minNonZero) + " to " : " must be an integer from 0 to ") + std::to_string(max);
		napi_throw_range_error(env, nullptr, message.c_str());
		return false;
	}
	out = (unsigned int)d;
	return true;
}

// Upgrading constructs fresh socket data, so open copies this into it.
void rememberUpgradeAddress(Res *res) {
	std::string_view address = res->getRemoteAddress();
	S->upgradeAddressLength = (int)std::min(address.length(), sizeof(S->upgradeAddress));
	if (S->upgradeAddressLength) memcpy(S->upgradeAddress, address.data(), S->upgradeAddressLength);
}

napi_value AppWs(napi_env env, napi_callback_info info) {
	Args<11> a(env, info);
	uint32_t appId;
	uWS::App *app = appFromId(env, a[0], appId);
	if (!app || refuseRouteWhileRouting(env)) return nullptr;
	ScratchScope scope;
	Bytes pattern = readBytes(env, a[1]);
	if (!pattern.ok) return nullptr;
	uint32_t routeId = (uint32_t)getNumber(env, a[2]);
	uWS::App::WebSocketBehavior<WsData> b;
	unsigned int idleTimeout = b.idleTimeout;
	if (!readIntegerOption(env, a[3], "maxPayloadLength", 0, UINT32_MAX, b.maxPayloadLength) ||
		!readIntegerOption(env, a[4], "idleTimeout", 8, 960, idleTimeout) ||
		!readIntegerOption(env, a[5], "maxBackpressure", 0, UINT32_MAX, b.maxBackpressure))
		return nullptr;
	b.idleTimeout = (unsigned short)idleTimeout;
	readFlagOption(env, a[6], b.closeOnBackpressureLimit);
	readFlagOption(env, a[7], b.sendPingsAutomatically);
	bool customUpgrade = getBool(env, a[8]);
	// uWebSockets gives each WebSocket route its own context, so the route records it once.
	b.upgrade = [routeId, appId, customUpgrade, recorded = false](Res *res, uWS::HttpRequest *req, us_socket_context_t *context) mutable {
		RoutingScope routing;
		if (!recorded) {
			S->appContexts[appId].push_back(context);
			recorded = true;
		}
		if (!customUpgrade) {
			rememberUpgradeAddress(res);
			res->template upgrade<WsData>({0, 0}, req->getHeader("sec-websocket-key"), req->getHeader("sec-websocket-protocol"),
				req->getHeader("sec-websocket-extensions"), context);
			return;
		}
		napi_env env = S->env;
		uint32_t gen;
		uint32_t slot = allocRes(res, gen);
		if (slot == NO_SLOT) {
			refuse(res);
			return;
		}
		installAbortHandler(res, slot, gen);
		S->res[slot].upgradeContext = context;
		napi_handle_scope scope;
		napi_open_handle_scope(env, &scope);
		// The context token names its response: it upgrades that response and no other.
		napi_value token;
		napi_create_external(env, (void *)(((uint64_t)gen << 32) | slot), nullptr, nullptr, &token);
		napi_type_tag_object(env, token, &UPGRADE_CONTEXT_TAG);
		napi_value argv[3] = {num(env, routeId), num(env, packHandle(slot, gen)), token};
		S->currentReq = req;
		S->currentRes = res;
		if (!callHook(H_WS_UPGRADE, 3, argv)) closeUnfinished(res, slot, gen);
		S->currentReq = nullptr;
		S->currentRes = nullptr;
		napi_close_handle_scope(env, scope);
	};
	b.open = [routeId](Ws *ws) {
		napi_env env = S->env;
		uWS::AsyncSocketData<false> *socketData = (uWS::WebSocketData *)us_socket_ext(0, (us_socket_t *)ws);
		memcpy(socketData->remoteAddress, S->upgradeAddress, (size_t)S->upgradeAddressLength);
		socketData->remoteAddressLength = S->upgradeAddressLength;
		WsData *d = ws->getUserData();
		uint32_t gen;
		uint32_t slot = allocWs(ws, gen);
		if (slot == NO_SLOT) {
			// close runs the close handler inline, which must see the refusal.
			d->slot = NO_SLOT;
			d->gen = 0;
			ws->close();
			return;
		}
		d->slot = slot;
		d->gen = gen;
		napi_handle_scope scope;
		napi_open_handle_scope(env, &scope);
		napi_value argv[2] = {num(env, routeId), num(env, packHandle(slot, gen))};
		callHook(H_WS_OPEN, 2, argv);
		napi_close_handle_scope(env, scope);
	};
	if (getBool(env, a[9])) b.message = [](Ws *ws, std::string_view message, uWS::OpCode op) {
		napi_env env = S->env;
		WsData *d = ws->getUserData();
		if (d->slot == NO_SLOT) return;
		napi_handle_scope scope;
		napi_open_handle_scope(env, &scope);
		if (napi_value payload = copyBytes(env, message)) {
			napi_value argv[3] = {num(env, packHandle(d->slot, d->gen)), payload, boolean(env, op == uWS::OpCode::BINARY)};
			callHook(H_WS_MESSAGE, 3, argv);
		}
		napi_close_handle_scope(env, scope);
	};
	if (getBool(env, a[10])) b.drain = [](Ws *ws) {
		napi_env env = S->env;
		WsData *d = ws->getUserData();
		if (d->slot == NO_SLOT) return;
		napi_handle_scope scope;
		napi_open_handle_scope(env, &scope);
		napi_value argv[1] = {num(env, packHandle(d->slot, d->gen))};
		callHook(H_WS_DRAIN, 1, argv);
		napi_close_handle_scope(env, scope);
	};
	b.close = [](Ws *ws, int code, std::string_view message) {
		napi_env env = S->env;
		WsData *d = ws->getUserData();
		uint32_t slot = d->slot;
		if (slot == NO_SLOT) return;
		uint32_t gen = d->gen;
		freeWs(slot);
		if (S->tearingDown) return;
		napi_handle_scope scope;
		napi_open_handle_scope(env, &scope);
		if (napi_value reason = copyBytes(env, message)) {
			napi_value argv[3] = {num(env, packHandle(slot, gen)), num(env, code), reason};
			callHook(H_WS_CLOSE, 3, argv);
		}
		napi_close_handle_scope(env, scope);
	};
	app->ws<WsData>(std::string(pattern.view), std::move(b));
	return nullptr;
}

// uWebSockets calls the listen handler before listen() returns, so cb is still a live value.
void listenResult(napi_env env, napi_value cb, uint32_t appId, us_listen_socket_t *socket) {
	napi_value arg;
	if (socket) {
		uint64_t id = S->nextListenerId++;
		S->listeners.push_back({id, appId, socket});
		addContext(appId, us_socket_context(0, (us_socket_t *)socket));
		napi_create_external(env, (void *)id, nullptr, nullptr, &arg);
		napi_type_tag_object(env, arg, &LISTEN_SOCKET_TAG);
	} else {
		arg = boolean(env, false);
	}
	napi_value result;
	napi_call_function(env, undef(env), cb, 1, &arg, &result);
}

// Returns the listener's index, -1 once it has been closed, or -2 (with a TypeError thrown) for a
// value that is not a listen socket.
ptrdiff_t findListener(napi_env env, napi_value token) {
	napi_valuetype type = napi_undefined;
	bool tagged = false;
	if (token) napi_typeof(env, token, &type);
	if (type == napi_external) napi_check_object_type_tag(env, token, &LISTEN_SOCKET_TAG, &tagged);
	if (!tagged) {
		napi_throw_type_error(env, nullptr, "Expected a listen socket passed to a listen callback");
		return -2;
	}
	void *id = nullptr;
	napi_get_value_external(env, token, &id);
	for (size_t index = 0; index < S->listeners.size(); index++)
		if (S->listeners[index].id == (uint64_t)id) return (ptrdiff_t)index;
	return -1;
}

void forgetListeners(uint32_t appId) {
	std::erase_if(S->listeners, [appId](const Listener &listener) { return listener.app == appId; });
}

napi_value AppListen(napi_env env, napi_callback_info info) {
	Args<5> a(env, info);
	uint32_t appId;
	uWS::App *app = appFromId(env, a[0], appId);
	if (!app) return nullptr;
	std::string host;
	napi_valuetype type;
	napi_typeof(env, a[1], &type);
	if (type == napi_string) {
		ScratchScope scope;
		host = std::string(readBytes(env, a[1]).view);
	}
	double port, options;
	if (!readInteger(env, a[2], "port", 0, 65535, port) || !readInteger(env, a[3], "options", 0, INT32_MAX, options)) return nullptr;
	napi_value cb = a[4];
	app->listen(host, (int)port, (int)options, [env, cb, appId](us_listen_socket_t *socket) { listenResult(env, cb, appId, socket); });
	return nullptr;
}

napi_value AppListenUnix(napi_env env, napi_callback_info info) {
	Args<3> a(env, info);
	uint32_t appId;
	uWS::App *app = appFromId(env, a[0], appId);
	if (!app) return nullptr;
	ScratchScope scope;
	Bytes path = readBytes(env, a[1], false);
	if (!path.ok) return nullptr;
	napi_value cb = a[2];
	app->listen([env, cb, appId](us_listen_socket_t *socket) { listenResult(env, cb, appId, socket); }, std::string(path.view));
	return nullptr;
}

napi_value AppClose(napi_env env, napi_callback_info info) {
	Args<1> a(env, info);
	uint32_t id;
	uWS::App *app = appFromId(env, a[0], id);
	if (!app) return nullptr;
	forgetListeners(id);
	app->close();
	return nullptr;
}

napi_value AppIdle(napi_env env, napi_callback_info info) {
	Args<1> a(env, info);
	uint32_t id;
	if (!appFromId(env, a[0], id)) return nullptr;
	for (const Listener &listener : S->listeners)
		if (listener.app == id) return boolean(env, false);
	for (us_socket_context_t *context : S->appContexts[id])
		if (uws_context_has_sockets(context)) return boolean(env, false);
	return boolean(env, true);
}

napi_value AppFree(napi_env env, napi_callback_info info) {
	Args<1> a(env, info);
	uint32_t id;
	uWS::App *app = appFromId(env, a[0], id);
	if (!app) return nullptr;
	forgetListeners(id);
	app->close();
	S->apps[id].reset();
	S->appContexts[id].clear();
	S->appFree.push_back(id);
	return nullptr;
}

napi_value ListenSocketClose(napi_env env, napi_callback_info info) {
	Args<1> a(env, info);
	ptrdiff_t i = findListener(env, a[0]);
	if (i < 0) return nullptr;
	us_listen_socket_close(0, S->listeners[i].socket);
	S->listeners.erase(S->listeners.begin() + i);
	return nullptr;
}

napi_value SocketLocalPort(napi_env env, napi_callback_info info) {
	Args<1> a(env, info);
	ptrdiff_t i = findListener(env, a[0]);
	if (i == -2) return nullptr;
	if (i == -1) {
		throwError(env, "The listen socket is closed");
		return nullptr;
	}
	return num(env, us_socket_local_port(0, (us_socket_t *)S->listeners[i].socket));
}


inline uWS::HttpRequest *currentRequest(napi_env env) {
	if (!S->currentReq) throwError(env, "uWS.HttpRequest must not be accessed after await or route handler return.");
	return S->currentReq;
}

napi_value ReqGetUrl(napi_env env, napi_callback_info) {
	auto *req = currentRequest(env);
	return req ? str(env, req->getUrl()) : nullptr;
}

napi_value ReqGetQuery(napi_env env, napi_callback_info info) {
	auto *req = currentRequest(env);
	if (!req) return nullptr;
	Args<1> a(env, info);
	std::string_view q;
	if (a.argc >= 1 && a[0]) {
		napi_valuetype type;
		napi_typeof(env, a[0], &type);
		if (type != napi_undefined) {
			ScratchScope scope;
			Bytes k = readBytes(env, a[0]);
			if (!k.ok) return nullptr;
			q = req->getQuery(k.view);
			return q.data() ? str(env, q) : nullptr;
		}
	}
	q = req->getQuery();
	return q.data() ? str(env, q) : nullptr;
}

napi_value ReqGetMethod(napi_env env, napi_callback_info) {
	auto *req = currentRequest(env);
	return req ? latin1(env, req->getMethod()) : nullptr;
}

napi_value ReqGetCaseSensitiveMethod(napi_env env, napi_callback_info) {
	auto *req = currentRequest(env);
	return req ? latin1(env, req->getCaseSensitiveMethod()) : nullptr;
}

napi_value ReqGetHeader(napi_env env, napi_callback_info info) {
	auto *req = currentRequest(env);
	if (!req) return nullptr;
	Args<1> a(env, info);
	ScratchScope scope;
	Bytes k = readBytes(env, a[0]);
	if (!k.ok) return nullptr;
	return str(env, req->getHeader(k.view));
}

napi_value ReqGetParameter(napi_env env, napi_callback_info info) {
	auto *req = currentRequest(env);
	if (!req) return nullptr;
	Args<1> a(env, info);
	napi_valuetype type = napi_undefined;
	if (a[0]) napi_typeof(env, a[0], &type);
	std::string_view value;
	if (type == napi_number) {
		double index = getNumber(env, a[0]);
		if (index >= 0 && index <= UINT16_MAX && index == std::floor(index)) value = req->getParameter((unsigned short)index);
	} else {
		ScratchScope scope;
		Bytes name = readBytes(env, a[0], false);
		if (!name.ok) return nullptr;
		value = req->getParameter(name.view);
	}
	return value.data() ? str(env, value) : nullptr;
}

napi_value ReqHeaders(napi_env env, napi_callback_info) {
	auto *req = currentRequest(env);
	return req ? headersArray(env, req) : nullptr;
}

napi_value proxyHeader(napi_env env, Res *res) {
	std::string_view header = res->getProxyHeader();
	return header.empty() ? undef(env) : copyBytes(env, header);
}

napi_value ReqGetProxyHeader(napi_env env, napi_callback_info) {
	if (!currentRequest(env)) return nullptr;
	// Closing or upgrading the response destroys the connection's HTTP state, its PROXY header included.
	if (!S->currentRes || us_socket_is_closed(0, (us_socket_t *)S->currentRes)) {
		throwError(env, "uWS.HttpRequest.getProxyHeader must not be called after its response closed or upgraded.");
		return nullptr;
	}
	return proxyHeader(env, S->currentRes);
}


// After a short tryEnd, uWebSockets would end the response short of its Content-Length, write bytes
// it does not count, or switch it to chunked framing.
bool rejectAfterPartial(napi_env env, uint32_t slot) {
	if (!S->res[slot].partialTotal) return false;
	throwError(env, "A response that tryEnd left short must be finished with tryEnd");
	return true;
}

napi_value ResWriteStatus(napi_env env, napi_callback_info info) {
	Args<2> a(env, info);
	Res *res = resFromHandle(env, a[0]);
	if (!res) return nullptr;
	ScratchScope scope;
	Bytes s = readBytes(env, a[1]);
	if (!s.ok) return nullptr;
	res->writeStatus(s.view);
	return nullptr;
}

napi_value ResWriteEarlyHints(napi_env env, napi_callback_info info) {
	Args<2> a(env, info);
	Res *res = resFromHandle(env, a[0]);
	if (!res) return nullptr;
	ScratchScope scope;
	Bytes lines = readBytes(env, a[1]);
	if (!lines.ok) return nullptr;
	napi_value result;
	napi_get_boolean(env, res->writeEarlyHints(lines.view), &result);
	return result;
}

napi_value ResWriteHeader(napi_env env, napi_callback_info info) {
	Args<3> a(env, info);
	uint32_t slot;
	Res *res = resFromHandle(env, a[0], &slot);
	if (!res || rejectAfterPartial(env, slot)) return nullptr;
	ScratchScope scope;
	Bytes name = readBytes(env, a[1]);
	if (!name.ok) return nullptr;
	Bytes value = readBytes(env, a[2]);
	if (!value.ok) return nullptr;
	res->writeHeader(name.view, value.view);
	return nullptr;
}

napi_value ResWrite(napi_env env, napi_callback_info info) {
	Args<2> a(env, info);
	uint32_t slot;
	Res *res = resFromHandle(env, a[0], &slot);
	if (!res) return nullptr;
	ScratchScope scope;
	Bytes d = readBytes(env, a[1]);
	if (!d.ok || (!d.view.empty() && rejectAfterPartial(env, slot))) return nullptr;
	return boolean(env, res->write(d.view));
}

napi_value ResEnd(napi_env env, napi_callback_info info) {
	Args<3> a(env, info);
	uint32_t slot;
	Res *res = resFromHandle(env, a[0], &slot);
	if (!res) return nullptr;
	ScratchScope scope;
	Bytes d = readBytes(env, a[1]);
	if (!d.ok || rejectAfterPartial(env, slot)) return nullptr;
	bool closeConnection = a.argc >= 3 && getBool(env, a[2]);
	completeRes(slot, res);
	res->end(d.view, closeConnection);
	return nullptr;
}

napi_value ResEndWithoutBody(napi_env env, napi_callback_info info) {
	Args<3> a(env, info);
	uint32_t slot;
	Res *res = resFromHandle(env, a[0], &slot);
	if (!res) return nullptr;
	std::optional<size_t> reported;
	napi_valuetype type = napi_undefined;
	if (a[1]) napi_typeof(env, a[1], &type);
	if (type != napi_undefined && type != napi_null) {
		double length;
		if (!readInteger(env, a[1], "reportedContentLength", 0, MAX_SAFE_INTEGER, length)) return nullptr;
		reported = (size_t)length;
	}
	if (rejectAfterPartial(env, slot)) return nullptr;
	bool closeConnection = a.argc >= 3 && getBool(env, a[2]);
	completeRes(slot, res);
	res->endWithoutBody(reported, closeConnection);
	return nullptr;
}

napi_value ResTryEnd(napi_env env, napi_callback_info info) {
	Args<3> a(env, info);
	uint32_t slot;
	Res *res = resFromHandle(env, a[0], &slot);
	if (!res) return nullptr;
	ScratchScope scope;
	Bytes d = readBytes(env, a[1]);
	if (!d.ok) return nullptr;
	double totalSize;
	if (!readInteger(env, a[2], "totalSize", 0, MAX_SAFE_INTEGER, totalSize)) return nullptr;
	uintmax_t partialTotal = S->res[slot].partialTotal;
	// A zero total is the one a short response already sent, or else this chunk as the whole body.
	uintmax_t total = totalSize ? (uintmax_t)totalSize : partialTotal ? partialTotal : d.view.size();
	// uWebSockets completes a response on an empty chunk, or once its offset equals the latest total.
	if (partialTotal && (d.view.empty() || total != partialTotal || res->getWriteOffset() + d.view.size() > total)) {
		throwError(env, "tryEnd must finish a short response with the totalSize it first gave");
		return nullptr;
	}
	if (d.view.size() > total) {
		throwError(env, "tryEnd was given more bytes than totalSize");
		return nullptr;
	}
	// uWebSockets would send this Content-Length and complete the response with none of its bytes.
	if (d.view.empty() && total) {
		throwError(env, "tryEnd needs data; end a bodyless response with endWithoutBody(totalSize)");
		return nullptr;
	}
	auto [ok, responded] = res->tryEnd(d.view, total);
	if (responded)
		completeRes(slot, res);
	else
		S->res[slot].partialTotal = total;
	napi_value arr;
	napi_create_array_with_length(env, 2, &arr);
	napi_set_element(env, arr, 0, boolean(env, ok));
	napi_set_element(env, arr, 1, boolean(env, responded));
	return arr;
}

napi_value ResCork(napi_env env, napi_callback_info info) {
	Args<2> a(env, info);
	Res *res = resFromHandle(env, a[0]);
	if (!res || !requireFunction(env, a[1], "cork requires a function")) return nullptr;
	napi_value fn = a[1];
	res->cork([env, fn]() { napi_call_function(env, undef(env), fn, 0, nullptr, nullptr); });
	return nullptr;
}

// writeStatus writes its argument raw, so statusAndHeaders may carry header lines after the status.
napi_value ResRespond(napi_env env, napi_callback_info info) {
	Args<4> a(env, info);
	uint32_t slot;
	Res *res = resFromHandle(env, a[0], &slot);
	if (!res) return nullptr;
	ScratchScope scope;
	Bytes head = readBytes(env, a[1]);
	if (!head.ok) return nullptr;
	Bytes body = readBytes(env, a[2]);
	if (!body.ok || rejectAfterPartial(env, slot)) return nullptr;
	bool closeConnection = a.argc >= 4 && getBool(env, a[3]);
	completeRes(slot, res);
	// One pointer fits MoveOnlyFunction's inline storage, so corking allocates nothing.
	struct {
		Res *res;
		std::string_view head, body;
		bool closeConnection;
	} r{res, head.view, body.view, closeConnection};
	res->cork([r = &r]() {
		r->res->writeStatus(r->head);
		r->res->end(r->body, r->closeConnection);
	});
	return nullptr;
}

struct HeaderSpan {
	const char *name;
	size_t nameLength;
	const char *value;
	size_t valueLength;
};

struct StagedValue {
	napi_value value;
	napi_valuetype type;
};

napi_value ResRespondHeaders(napi_env env, napi_callback_info info) {
	Args<5> a(env, info);
	uint32_t slot;
	Res *res = resFromHandle(env, a[0], &slot);
	if (!res || rejectAfterPartial(env, slot)) return nullptr;
	uint32_t gen = S->res[slot].gen;
	uint32_t n = 0;
	bool isArray = false;
	if (a[2]) napi_is_array(env, a[2], &isArray);
	if (isArray) napi_get_array_length(env, a[2], &n);
	if ((!isArray && !isUndefined(env, a[2])) || n % 2) {
		napi_throw_type_error(env, nullptr, HEADERS_SHAPE);
		return nullptr;
	}
	// Reading an element can run a getter, which may end this response or free bytes already
	// borrowed, so every element is read before either happens. Staging grows with the elements
	// read, so a sparse array with a huge length fails at its first hole, and running out of memory
	// throws to JavaScript rather than terminating the process.
	SmallVector<StagedValue, 128> values;
	SmallVector<HeaderSpan, 64> headers;
	ScratchScope scope;
	Bytes status;
	try {
		for (uint32_t i = 0; i < n; i++) {
			StagedValue staged;
			if (napi_get_element(env, a[2], i, &staged.value) != napi_ok) return nullptr;
			napi_typeof(env, staged.value, &staged.type);
			if (staged.type == napi_undefined) {
				napi_throw_type_error(env, nullptr, HEADERS_SHAPE);
				return nullptr;
			}
			values.push_back(staged);
		}
		status = readBytes(env, a[1]);
		if (!status.ok) return nullptr;
		for (uint32_t i = 0; i < n; i += 2) {
			Bytes name = readBytesOfType(env, values[i].value, values[i].type, false);
			if (!name.ok) return nullptr;
			Bytes value = readBytesOfType(env, values[i + 1].value, values[i + 1].type, false);
			if (!value.ok) return nullptr;
			headers.push_back({name.view.data(), name.view.size(), value.view.data(), value.view.size()});
		}
	} catch (const std::bad_alloc &) {
		throwError(env, "Out of memory reading headers");
		return nullptr;
	}
	Bytes body = readBytes(env, a[3]);
	if (!body.ok) return nullptr;
	bool closeConnection = a.argc >= 5 && getBool(env, a[4]);
	if (n) {
		if (S->res[slot].gen != gen || !S->res[slot].res) {
			throwError(env, RESPONSE_GONE);
			return nullptr;
		}
		if (rejectAfterPartial(env, slot)) return nullptr;
	}
	completeRes(slot, res);
	struct {
		Res *res;
		std::string_view status, body;
		SmallVector<HeaderSpan, 64> *headers;
		uint32_t pairs;
		bool closeConnection;
	} r{res, status.view, body.view, &headers, n / 2, closeConnection};
	res->cork([r = &r]() {
		r->res->writeStatus(r->status);
		for (uint32_t i = 0; i < r->pairs; i++) {
			HeaderSpan &header = (*r->headers)[i];
			r->res->writeHeader({header.name, header.nameLength}, {header.value, header.valueLength});
		}
		r->res->end(r->body, r->closeConnection);
	});
	return nullptr;
}

napi_value ResClose(napi_env env, napi_callback_info info) {
	Args<1> a(env, info);
	uint32_t slot;
	Res *res = resFromHandle(env, a[0], &slot, true);
	if (!res) return nullptr;
	// The abort handler (still installed while the response is pending) frees the slot and calls JS.
	res->close();
	if (slot < S->res.size() && S->res[slot].res == res) freeRes(slot);
	return nullptr;
}

napi_value ResGetRemoteAddress(napi_env env, napi_callback_info info) {
	Args<1> a(env, info);
	Res *res = resFromHandle(env, a[0]);
	return res ? copyBytes(env, res->getRemoteAddress()) : nullptr;
}

napi_value ResGetProxyHeader(napi_env env, napi_callback_info info) {
	Args<1> a(env, info);
	Res *res = resFromHandle(env, a[0]);
	return res ? proxyHeader(env, res) : nullptr;
}

napi_value ResGetConnectionData(napi_env env, napi_callback_info info) {
	Args<1> a(env, info);
	Res *res = resFromHandle(env, a[0]);
	if (!res) return nullptr;
	void *value = res->getConnectionData();
	if (!value) return undef(env);
	napi_value out = nullptr;
	napi_get_reference_value(env, (napi_ref)value, &out);
	return out;
}

napi_value ResSetConnectionData(napi_env env, napi_callback_info info) {
	Args<2> a(env, info);
	Res *res = resFromHandle(env, a[0]);
	if (!res) return nullptr;
	napi_valuetype type = napi_undefined;
	if (a[1]) napi_typeof(env, a[1], &type);
	if (type == napi_undefined) {
		res->setConnectionData(nullptr);
		return nullptr;
	}
	if (type != napi_object && type != napi_function) {
		napi_throw_type_error(env, nullptr, "setConnectionData takes an object, a function or undefined");
		return nullptr;
	}
	napi_ref ref = nullptr;
	if (napi_create_reference(env, a[1], 1, &ref) != napi_ok) return nullptr;
	res->setConnectionData(ref);
	return nullptr;
}

napi_value ResGetWriteOffset(napi_env env, napi_callback_info info) {
	Args<1> a(env, info);
	Res *res = resFromHandle(env, a[0]);
	return res ? num(env, (double)res->getWriteOffset()) : nullptr;
}

napi_value ResPause(napi_env env, napi_callback_info info) {
	Args<1> a(env, info);
	Res *res = resFromHandle(env, a[0], nullptr, true);
	if (res) res->pause();
	return nullptr;
}

napi_value ResResume(napi_env env, napi_callback_info info) {
	Args<1> a(env, info);
	Res *res = resFromHandle(env, a[0], nullptr, true);
	if (res) res->resume();
	return nullptr;
}

// Holds its own reference to fn: chunks can keep arriving after the response completes, when the
// slot may already be reused.
napi_value ResOnData(napi_env env, napi_callback_info info) {
	Args<2> a(env, info);
	uint32_t slot;
	Res *res = resFromHandle(env, a[0], &slot);
	if (!res || !requireFunction(env, a[1], "onData requires a function")) return nullptr;
	JsRef ref(env, a[1]);
	if (!ref.ref) return nullptr;
	uint32_t gen = S->res[slot].gen;
	// onDataV2, unlike onData, wraps nothing around this callback, whose 16 bytes of captures fit inline.
	res->onDataV2([ref = std::move(ref), slot, gen](std::string_view data, uint64_t remaining) {
		// Closing or upgrading the response inside fn destroys this callback, so nothing after fn reads a
		// capture.
		uint32_t selfSlot = slot, selfGen = gen;
		bool aborted = remaining == uWS::HttpResponseData<false>::BODY_ABORTED;
		// The connection closed after its response completed, possibly inside the call that completed it:
		// the response is retired before fn hears, so fn cannot reach a closed socket through it.
		if (aborted && selfSlot < S->res.size() && S->res[selfSlot].gen == selfGen && S->res[selfSlot].res)
			freeRes(selfSlot);
		// A response that completed before its body ended retires once fn has had the last chunk.
		struct RetireAfterBody {
			uint32_t slot, gen;
			bool last;
			~RetireAfterBody() {
				if (last && slot < S->res.size() && S->res[slot].gen == gen && S->res[slot].completed) freeRes(slot);
			}
		} retireAfterBody{selfSlot, selfGen, remaining == 0};
		if (S->tearingDown) return;
		napi_env env = S->env;
		napi_handle_scope scope;
		napi_open_handle_scope(env, &scope);
		napi_value fn = nullptr, global, result;
		if (napi_get_reference_value(env, ref.ref, &fn) != napi_ok || !fn) {
			napi_close_handle_scope(env, scope);
			return;
		}
		napi_value chunk = copyBytes(env, data);
		if (!chunk) {
			napi_close_handle_scope(env, scope);
			return;
		}
		napi_get_global(env, &global);
		// A connection that closes before the body's last chunk calls fn once more, with aborted true.
		napi_value argv[3] = {chunk, boolean(env, remaining == 0), aborted ? boolean(env, true) : nullptr};
		napi_status st = napi_make_callback(env, nullptr, global, fn, aborted ? 3 : 2, argv, &result);
		if (st == napi_pending_exception) {
			napi_value err;
			napi_get_and_clear_last_exception(env, &err);
			napi_fatal_exception(env, err);
			closeUnfinished(S->res[selfSlot].res, selfSlot, selfGen);
		}
		napi_close_handle_scope(env, scope);
	});
	return nullptr;
}

// JavaScript finds the callback from the handle on each call, so a stale handle reaches nothing.
napi_value ResOnWritable(napi_env env, napi_callback_info info) {
	Args<1> a(env, info);
	uint32_t slot;
	Res *res = resFromHandle(env, a[0], &slot);
	if (!res) return nullptr;
	uint32_t gen = S->res[slot].gen;
	res->onWritable([res, slot, gen](uintmax_t offset) -> bool {
		napi_env env = S->env;
		napi_handle_scope scope;
		napi_open_handle_scope(env, &scope);
		napi_value argv[2] = {num(env, packHandle(slot, gen)), num(env, (double)offset)};
		napi_value r = callHook(H_WRITABLE, 2, argv);
		bool ok = true;
		if (!r) {
			closeUnfinished(res, slot, gen);
		} else {
			bool b;
			if (napi_get_value_bool(env, r, &b) == napi_ok) ok = b;
		}
		napi_close_handle_scope(env, scope);
		return ok;
	});
	return nullptr;
}

napi_value ResUpgrade(napi_env env, napi_callback_info info) {
	Args<5> a(env, info);
	uint32_t slot;
	Res *res = resFromHandle(env, a[0], &slot);
	if (!res || rejectAfterPartial(env, slot)) return nullptr;
	ScratchScope scope;
	Bytes key = readBytes(env, a[1]);
	if (!key.ok) return nullptr;
	// The handshake reads exactly 24 bytes of key; uWebSockets routes only requests that sent that many.
	if (key.view.length() != 24) {
		napi_throw_type_error(env, nullptr, "upgrade requires the request's 24-byte Sec-WebSocket-Key");
		return nullptr;
	}
	Bytes protocol = readBytes(env, a[2]);
	if (!protocol.ok) return nullptr;
	Bytes extensions = readBytes(env, a[3]);
	if (!extensions.ok) return nullptr;
	napi_valuetype type = napi_undefined;
	bool tagged = false;
	if (a[4]) napi_typeof(env, a[4], &type);
	if (type == napi_external) napi_check_object_type_tag(env, a[4], &UPGRADE_CONTEXT_TAG, &tagged);
	if (!tagged) {
		napi_throw_type_error(env, nullptr, "upgrade requires the context passed to the upgrade handler");
		return nullptr;
	}
	void *token = nullptr;
	napi_get_value_external(env, a[4], &token);
	if ((uint64_t)token != (((uint64_t)S->res[slot].gen << 32) | slot) || !S->res[slot].upgradeContext) {
		throwError(env, "upgrade requires the context passed to this response's upgrade handler");
		return nullptr;
	}
	us_socket_context_t *context = S->res[slot].upgradeContext;
	if (S->currentRes == res) S->currentRes = nullptr;
	rememberUpgradeAddress(res);
	freeRes(slot);
	res->template upgrade<WsData>({0, 0}, key.view, protocol.view, extensions.view, context);
	return nullptr;
}


napi_value WsSend(napi_env env, napi_callback_info info) {
	Args<4> a(env, info);
	Ws *ws = wsFromHandle(env, a[0]);
	if (!ws) return nullptr;
	ScratchScope scope;
	Bytes d = readBytes(env, a[1]);
	if (!d.ok) return nullptr;
	bool binary = a.argc >= 3 && getBool(env, a[2]);
	bool compress = a.argc >= 4 && getBool(env, a[3]);
	return num(env, ws->send(d.view, binary ? uWS::OpCode::BINARY : uWS::OpCode::TEXT, compress));
}

inline bool isValidCloseCode(int code) {
	return (code >= 1000 && code <= 1014 && code != 1004 && code != 1005 && code != 1006) || (code >= 3000 && code <= 4999);
}

napi_value WsEnd(napi_env env, napi_callback_info info) {
	Args<3> a(env, info);
	Ws *ws = wsFromHandle(env, a[0]);
	if (!ws) return nullptr;
	double code = 0;
	if (!isUndefined(env, a[1])) {
		if (!readInteger(env, a[1], "code", 1000, 4999, code)) return nullptr;
		if (!isValidCloseCode((int)code)) {
			napi_throw_range_error(env, nullptr, "code is not a valid RFC 6455 close status code");
			return nullptr;
		}
	}
	ScratchScope scope;
	Bytes msg;
	if (a.argc >= 3) {
		msg = readBytes(env, a[2]);
		if (!msg.ok) return nullptr;
		if (msg.view.size() > 123) {
			napi_throw_range_error(env, nullptr, "A close reason carries at most 123 bytes");
			return nullptr;
		}
	}
	ws->end((int)code, msg.view);
	return nullptr;
}

napi_value WsClose(napi_env env, napi_callback_info info) {
	Args<1> a(env, info);
	Ws *ws = wsFromHandle(env, a[0]);
	if (ws) ws->close();
	return nullptr;
}

napi_value WsPing(napi_env env, napi_callback_info info) {
	Args<2> a(env, info);
	Ws *ws = wsFromHandle(env, a[0]);
	if (!ws) return nullptr;
	ScratchScope scope;
	Bytes msg;
	if (a.argc >= 2) {
		msg = readBytes(env, a[1]);
		if (!msg.ok) return nullptr;
	}
	// RFC 6455 Section 5.5: the peer fails the connection on a longer control frame.
	if (msg.view.size() > 125) {
		napi_throw_range_error(env, nullptr, "A ping carries at most 125 bytes");
		return nullptr;
	}
	return num(env, ws->send(msg.view, uWS::OpCode::PING));
}

napi_value WsGetBufferedAmount(napi_env env, napi_callback_info info) {
	Args<1> a(env, info);
	Ws *ws = wsFromHandle(env, a[0]);
	return ws ? num(env, ws->getBufferedAmount()) : nullptr;
}

napi_value WsGetRemoteAddress(napi_env env, napi_callback_info info) {
	Args<1> a(env, info);
	Ws *ws = wsFromHandle(env, a[0]);
	return ws ? copyBytes(env, ws->getRemoteAddress()) : nullptr;
}

// A worker's teardown aborts the process if a libuv handle is still open, and freeing an app frees
// its socket contexts without closing their sockets. So every app closes its sockets first, which
// runs their close and abort handlers outside JavaScript, and then their memory is released.
void Cleanup(void *arg) {
	State *state = (State *)arg;
	state->tearingDown = true;
	for (auto &app : state->apps)
		if (app) app->close();
	us_internal_free_closed_sockets((us_loop_t *)uWS::Loop::get());
	state->apps.clear();
	uWS::Loop::get()->free();
	for (auto &r : state->hooks)
		if (r) napi_delete_reference(state->env, r);
	for (size_t i = 0; i < commonNames.count; i++) napi_delete_reference(state->env, commonNames.refs[i]);
	commonNames.count = 0;
	S = nullptr;
	delete state;
}

} // namespace

napi_value InitUws(napi_env env, napi_value exports) {
	if (S) {
		napi_throw_error(env, nullptr, "Harper's uWS binding is already loaded on this thread");
		return nullptr;
	}
	S = new State();
	S->env = env;
	uv_loop_t *loop = nullptr;
	napi_get_uv_event_loop(env, &loop);
	uWS::Loop::get(loop);
	initCommonNames(env);
	napi_add_env_cleanup_hook(env, Cleanup, S);

	napi_property_descriptor props[] = {
#define FN(name, fn) {name, nullptr, fn, nullptr, nullptr, nullptr, napi_default, nullptr}
		FN("init", Init),
		FN("appCreate", AppCreate),
		FN("appReceiveDeadlines", AppReceiveDeadlines),
		FN("appRoute", AppRoute),
		FN("appWs", AppWs),
		FN("appListen", AppListen),
		FN("appListenUnix", AppListenUnix),
		FN("appClose", AppClose),
		FN("appFree", AppFree),
		FN("appIdle", AppIdle),
		FN("listenSocketClose", ListenSocketClose),
		FN("socketLocalPort", SocketLocalPort),
		FN("reqGetUrl", ReqGetUrl),
		FN("reqGetQuery", ReqGetQuery),
		FN("reqGetMethod", ReqGetMethod),
		FN("reqGetCaseSensitiveMethod", ReqGetCaseSensitiveMethod),
		FN("reqGetHeader", ReqGetHeader),
		FN("reqGetParameter", ReqGetParameter),
		FN("reqHeaders", ReqHeaders),
		FN("reqGetProxyHeader", ReqGetProxyHeader),
		FN("resWriteStatus", ResWriteStatus),
		FN("resWriteEarlyHints", ResWriteEarlyHints),
		FN("resWriteHeader", ResWriteHeader),
		FN("resWrite", ResWrite),
		FN("resEnd", ResEnd),
		FN("resEndWithoutBody", ResEndWithoutBody),
		FN("resTryEnd", ResTryEnd),
		FN("resCork", ResCork),
		FN("resRespond", ResRespond),
		FN("resRespondHeaders", ResRespondHeaders),
		FN("resClose", ResClose),
		FN("resGetRemoteAddress", ResGetRemoteAddress),
		FN("resGetProxyHeader", ResGetProxyHeader),
		FN("resGetConnectionData", ResGetConnectionData),
		FN("resSetConnectionData", ResSetConnectionData),
		FN("resGetWriteOffset", ResGetWriteOffset),
		FN("resPause", ResPause),
		FN("resResume", ResResume),
		FN("resOnData", ResOnData),
		FN("resOnWritable", ResOnWritable),
		FN("resUpgrade", ResUpgrade),
		FN("wsSend", WsSend),
		FN("wsEnd", WsEnd),
		FN("wsClose", WsClose),
		FN("wsPing", WsPing),
		FN("wsGetBufferedAmount", WsGetBufferedAmount),
		FN("wsGetRemoteAddress", WsGetRemoteAddress),
#undef FN
	};
	napi_define_properties(env, exports, sizeof(props) / sizeof(props[0]), props);
	napi_set_named_property(env, exports, "readOutlivesResponse", boolean(env, true));
	return exports;
}
