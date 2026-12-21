#!/usr/bin/env bash
# Decides whether a Unit Test run builds and tests Harper's native addon on every target.
#
#   native-changes.sh <event> [<base commit>]
#
# A pull request is compared with its merge commit's first parent (checkout with fetch-depth: 2), a push
# with the commit it replaced. Results go to GITHUB_OUTPUT as build=true|false.
set -euo pipefail

fail() {
	echo "::error::$*" >&2
	exit 1
}

output() {
	if [[ -n "${GITHUB_OUTPUT:-}" ]]; then echo "$1" >> "$GITHUB_OUTPUT"; fi
	echo "$1"
}

event=${1:?usage: native-changes.sh <event> [<base commit>]}
base=${2:-}

if [[ ! -d native ]]; then
	output build=false
	exit 0
fi

case "$event" in
	pull_request) base=HEAD^1 ;;
	push)
		if [[ -z "$base" || "$base" =~ ^0+$ ]] || ! git fetch --quiet --depth=1 origin "$base"; then
			output build=true
			exit 0
		fi
		;;
	*)
		output build=true
		exit 0
		;;
esac

changed=$(git diff --name-only "$base" HEAD) || fail "could not compare HEAD with $base"
# The addon builds with the root lockfile's node-gyp and TypeScript, and its loader reads utility/packageUtils.js.
toolchain() {
	git show "$1:package-lock.json" | jq -c '[.packages["node_modules/node-gyp"].version, .packages["node_modules/typescript"].version]'
}
scripts() {
	git show "$1:package.json" | jq -cS '.scripts | with_entries(select(.key | endswith(":native")))'
}
if grep -qE '^(native/|utility/packageUtils\.js$|\.github/workflows/native-build\.yml$|\.github/scripts/native-changes\.sh$)' <<< "$changed"; then
	output build=true
elif grep -qx package-lock.json <<< "$changed" && [[ "$(toolchain "$base")" != "$(toolchain HEAD)" ]]; then
	output build=true
elif grep -qx package.json <<< "$changed" && [[ "$(scripts "$base")" != "$(scripts HEAD)" ]]; then
	output build=true
else
	output build=false
fi
