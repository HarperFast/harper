#!/bin/sh
# One Linux target's CI leg, run from the checkout root inside its build image: node:24-bullseye fixes the
# glibc floor at 2.31, node:24-alpine builds musl. VERSION, when set, is the version the archive is packed at.
#
#   docker run --rm -v "$PWD:/src" -w /src node:24-bullseye sh native/scripts/ciLinux.sh linux-x64-glibc
set -eu
target=$1
if command -v apk > /dev/null; then
	apk add --no-cache python3 make g++ linux-headers binutils > /dev/null
fi
npm ci --ignore-scripts --no-audit --no-fund
npx node-gyp rebuild --directory native -j "$(nproc)"
npm run typecheck:native
node native/scripts/checkBinary.mts "$target" native/build/Release/harper.node
npm run test:native
node native/scripts/pack.mts "$target" native-pack "${VERSION:-}"
node native/scripts/smokeInstalled.mts native-pack
