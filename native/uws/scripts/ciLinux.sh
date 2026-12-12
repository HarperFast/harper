#!/bin/sh
# One Linux target's CI leg, run from the checkout root inside its build image: node:24-bullseye fixes the
# glibc floor at 2.31, node:24-alpine builds musl.
#
#   docker run --rm -v "$PWD:/src" -w /src node:24-bullseye sh native/uws/scripts/ciLinux.sh linux-x64-glibc
set -eu
target=$1
if command -v apk > /dev/null; then
	apk add --no-cache python3 make g++ linux-headers binutils > /dev/null
fi
npm ci --ignore-scripts --no-audit --no-fund
cd native/uws
npm run build:binding -- -j "$(nproc)"
npm run build:js
npm run typecheck
node scripts/checkBinary.mts "$target" build/Release/uws.node
npm test
node scripts/pack.mts "$target" ../../uws-pack
node scripts/smokeInstalled.mts --tarballs ../../uws-pack
