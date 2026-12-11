#!/usr/bin/env bash
# Decides whether a Unit Test run builds the uWS binding, and on a pull request refuses one that ships,
# under a version npm already has, other files than the commit that version was built from (its gitHead).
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
# The binding builds with the root lockfile's node-gyp and TypeScript.
toolchain() {
	git show "$1:package-lock.json" | jq -c '[.packages["node_modules/node-gyp"].version, .packages["node_modules/typescript"].version]'
}
if ! grep -qE '^(native/uws/|\.github/workflows/uws-build\.yml$)' <<< "$changed"; then
	if grep -qx package-lock.json <<< "$changed" && [[ "$(toolchain "$base")" != "$(toolchain HEAD)" ]]; then
		output build=true
	else
		output build=false
	fi
	exit 0
fi
output build=true

[[ "$event" == pull_request ]] || exit 0
# The tests are in no package; everything else under native/uws is. The build workflow, like the
# toolchain, changes how the packages build, and only a version bump publishes that.
shipped=(native/uws ':(exclude)native/uws/test')
[[ -n $(git diff --name-only "$base" HEAD -- "${shipped[@]}") ]] || exit 0
version=$(jq -r .version native/uws/package.json) || fail 'could not read native/uws/package.json'
# The facade and its platform packages (native/uws/scripts/targets.mts): a publish that failed part way
# leaves some of them published.
packages=(uws uws-darwin-arm64 uws-darwin-x64 uws-linux-arm64-glibc uws-linux-arm64-musl uws-linux-x64-glibc
	uws-linux-x64-musl uws-win32-x64)
for name in "${packages[@]}"; do
	package=@harperfast/$name@$version
	# npm prints nothing for a version the package lacks, and reports E404 for a package not published yet.
	if published=$(npm view "$package" version --json 2> /dev/null); then
		[[ -n "$published" ]] || continue
	elif [[ $(jq -r '.error.code? // empty' <<< "$published" 2> /dev/null) == E404 ]]; then
		continue
	else
		fail "could not read $package from the registry"
	fi
	source=$(npm view "$package" gitHead) || fail "could not read the gitHead of $package"
	[[ "$source" =~ ^[0-9a-f]{40}$ ]] || fail "$package names no commit it was built from — raise version in native/uws/package.json"
	# One version is one source commit, even where two commits ship the same files.
	[[ -z "${built_from:-}" || "$source" == "$built_from" ]] ||
		fail "the packages of $version were built from $built_from and from $source — raise version in native/uws/package.json"
	built_from=$source
	git cat-file -e "$source^{commit}" 2> /dev/null || git fetch --quiet --no-tags --depth=1 origin "$source" ||
		fail "could not fetch $source, the commit $package was built from"
	differs=$(git diff --name-only "$source" HEAD -- "${shipped[@]}") || fail "could not compare HEAD with $source"
	[[ -z "$differs" ]] || fail "$package is published, built from $source, and this pull request ships other files under it:" \
		"$(tr '\n' ' ' <<< "$differs")— raise version in native/uws/package.json"
done
