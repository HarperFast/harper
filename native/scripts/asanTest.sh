#!/bin/bash
# Builds a copy of the binding with AddressSanitizer and runs its tests. The copy also poisons each
# socket's extension right after its destructor runs, so reading a closed socket's destroyed state
# fails as well as reading freed memory. Run from the checkout root (memory.test.mts is left out: ASan's
# quarantine holds freed memory, which it measures):
#
#   docker run --rm -v "$PWD:/src" -w /src node:24-bookworm bash native/scripts/asanTest.sh
set -euo pipefail
work=$(mktemp -d)
# The tests find a checkout's native/ beside its package.json, Harper's loader in utility/, and the PROXY decoder in server/.
tar --exclude=./native/build --exclude=./node_modules -cf - package.json utility native server/serverHelpers/proxyProtocol.ts server/serverHelpers/peerAddress.ts | tar -C "$work" -xf -
cd "$work/native/deps/uWebSockets/src"
perl -0pi -e 's|(httpResponseData->~HttpResponseData<SSL>\(\);)|$1 ASAN_POISON_MEMORY_REGION(httpResponseData, sizeof(HttpResponseData<SSL>));|' HttpContext.h
perl -0pi -e 's|(webSocketData->~WebSocketData\(\);)|$1 ASAN_POISON_MEMORY_REGION(webSocketData, sizeof(WebSocketData));|' WebSocketContext.h
# Each destructor call the substitutions anchor on must still exist.
grep -q 'ASAN_POISON_MEMORY_REGION(httpResponseData' HttpContext.h
grep -q 'ASAN_POISON_MEMORY_REGION(webSocketData' WebSocketContext.h
sed -i '1i #include <sanitizer/asan_interface.h>' HttpContext.h WebSocketContext.h
cd "$work/native"
flags='-fsanitize=address -fno-omit-frame-pointer -g'
CFLAGS=$flags CXXFLAGS=$flags LDFLAGS=-fsanitize=address \
	node /usr/local/lib/node_modules/npm/node_modules/node-gyp/bin/node-gyp.js rebuild -j "$(nproc)" > build.log 2>&1 ||
	{
		tail -40 build.log
		exit 1
	}
tests=()
for test in test/*.test.mts; do
	[ "$test" = test/memory.test.mts ] || tests+=("$test")
done
LD_PRELOAD=$(gcc -print-file-name=libasan.so) ASAN_OPTIONS=detect_leaks=0 \
	node --test --test-concurrency=1 --test-timeout=120000 "${tests[@]}"
