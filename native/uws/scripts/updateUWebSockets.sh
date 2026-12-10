#!/bin/sh
# Replaces deps/ with a uWebSockets release tag and the uSockets commit that tag pins, keeping only
# the sources binding.gyp compiles and both licenses, and records both commits in deps/VERSION.
# Rerunning it at the recorded tag reproduces deps/ exactly.
#
#   sh scripts/updateUWebSockets.sh v20.78.0
set -eu
tag=$1
root=$(cd "$(dirname "$0")/.." && pwd)
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
git -c advice.detachedHead=false clone --quiet --depth 1 --branch "$tag" https://github.com/uNetworking/uWebSockets.git "$work/uWebSockets"
git -C "$work/uWebSockets" submodule update --quiet --init --depth 1 uSockets
rm -rf "$root/deps/uWebSockets"
mkdir -p "$root/deps/uWebSockets/uSockets"
cp -R "$work/uWebSockets/src" "$work/uWebSockets/LICENSE" "$root/deps/uWebSockets/"
cp -R "$work/uWebSockets/uSockets/src" "$work/uWebSockets/uSockets/LICENSE" "$root/deps/uWebSockets/uSockets/"
printf 'uWebSockets %s %s\nuSockets %s\n' "$tag" "$(git -C "$work/uWebSockets" rev-parse HEAD)" \
	"$(git -C "$work/uWebSockets/uSockets" rev-parse HEAD)" > "$root/deps/VERSION"
