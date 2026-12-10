#!/usr/bin/env bash
# Decides whether a Unit Test run builds the uWS binding, and on a pull request refuses one that changes
# what the binding's packages ship while native/uws/package.json still names a published version.
#
#   uws-changes.sh <event> [<base commit>]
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

event=${1:?usage: uws-changes.sh <event> [<base commit>]}
base=${2:-}

if [[ ! -d native/uws ]]; then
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
if ! grep -qE '^(native/uws/|\.github/workflows/uws-build\.yml$)' <<< "$changed"; then
	output build=false
	exit 0
fi
output build=true

[[ "$event" == pull_request ]] || exit 0
# The tests are in no package; everything else under native/uws, and the workflow that builds the
# packages, is.
shipped=$(grep -E '^(native/uws/|\.github/workflows/uws-build\.yml$)' <<< "$changed" | grep -v '^native/uws/test/' || true)
[[ -n "$shipped" ]] || exit 0
version=$(jq -r .version native/uws/package.json) || fail 'could not read native/uws/package.json'
# npm reports E404 both for a version the package lacks and for a package not published yet.
if published=$(npm view "@harperfast/uws@$version" version --json 2> /dev/null); then
	if [[ -n "$published" ]]; then
		fail "@harperfast/uws@$version is already published, and this pull request changes what it ships:" \
			"$(tr '\n' ' ' <<< "$shipped")— raise version in native/uws/package.json"
	fi
elif [[ $(jq -r '.error.code? // empty' <<< "$published" 2> /dev/null) != E404 ]]; then
	fail "could not read @harperfast/uws@$version from the registry"
fi
