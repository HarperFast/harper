#!/bin/sh
# Replaces deps/uWebSockets with a uWebSockets tag or commit and the uSockets commit it pins, keeping
# only their src directories and both licenses, then applies deps/patches/*.patch in order and records
# both commits and the patches in deps/VERSION. Given the commit a tag resolved to as well, it fetches
# that commit and still records the tag, which is how CI reproduces deps/ exactly from deps/VERSION
# even after the tag moves.
#
#   sh scripts/updateUWebSockets.sh v20.81.0
set -eu
ref=$1
commit=${2:-$1}
root=$(cd "$(dirname "$0")/.." && pwd)
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
git init --quiet "$work/uWebSockets"
git -C "$work/uWebSockets" fetch --quiet --depth 1 https://github.com/uNetworking/uWebSockets.git "$commit"
git -C "$work/uWebSockets" -c advice.detachedHead=false checkout --quiet FETCH_HEAD
git -C "$work/uWebSockets" submodule update --quiet --init --depth 1 uSockets
for patch in "$root"/deps/patches/*.patch; do
	[ -e "$patch" ] || continue
	patch --quiet --batch --forward --fuzz=0 -p1 -d "$work/uWebSockets" < "$patch"
done
rm -rf "$root/deps/uWebSockets"
mkdir -p "$root/deps/uWebSockets/uSockets"
cp -R "$work/uWebSockets/src" "$work/uWebSockets/LICENSE" "$root/deps/uWebSockets/"
cp -R "$work/uWebSockets/uSockets/src" "$work/uWebSockets/uSockets/LICENSE" "$root/deps/uWebSockets/uSockets/"
{
	printf 'uWebSockets %s %s\nuSockets %s\n' "$ref" "$(git -C "$work/uWebSockets" rev-parse HEAD)" \
		"$(git -C "$work/uWebSockets/uSockets" rev-parse HEAD)"
	for patch in "$root"/deps/patches/*.patch; do
		if [ -e "$patch" ]; then printf 'patch %s\n' "$(basename "$patch")"; fi
	done
} > "$root/deps/VERSION"
