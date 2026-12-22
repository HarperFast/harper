#!/bin/sh
# Lays the one platform archive pack.mts wrote in <directory> into an installed Harper's node_modules, where
# npm puts it, replacing any copy npm installed: an image carries the addon its own build stage built from
# the same commit, including before the release publishes the platform packages to npm.
#
#   sh native/scripts/installPlatform.sh native-pack "$(npm root --global)/harper"
set -eu
set -- "$1"/*.tgz "$2"
[ $# -eq 2 ] && [ -f "$1" ] || { echo "expected one archive in $1" >&2; exit 1; }
name=$(tar -xzOf "$1" package/package.json | node -p 'JSON.parse(require("node:fs").readFileSync(0, "utf8")).name')
target="$2/node_modules/$name"
rm -rf "$target"
mkdir -p "$target"
tar -xzf "$1" --strip-components=1 -C "$target"
