#!/usr/bin/env bash
# The npm archives of one release, in one directory:
#   harper-<version>.tgz, harperfast-harper-<version>.tgz, harperfast-harper-<target>-<version>.tgz for each
#   target native/scripts/targets.mts names and, when the tree has pro/, harperfast-harper-pro-<version>.tgz.
#
#   release-packages.sh alias <harper archive> <output archive>       harper renamed to @harperfast/harper
#   release-packages.sh download <tag> <dir> <version> <has-pro>     the archives and manifest of a GitHub release
#   release-packages.sh verify <dir> <version> <has-pro>              check the archives themselves
#   release-packages.sh manifest <dir> <version> <commit> <has-pro>   write <dir>/release-manifest.json
#   release-packages.sh check-manifest <dir> <version> <commit> <has-pro>
#                                                                     the files are exactly the manifest's, byte for byte
#   release-packages.sh targets                                       the native targets, one per line
set -euo pipefail

root=$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd -P)
packageRepository='git+https://github.com/HarperFast/harper.git'
fail() {
	echo "::error::$*" >&2
	exit 1
}

# Read once, here: a failing command inside a `for ... in $(...)` list would leave the loop empty and silent.
nativeTargets=$(node --no-warnings "$root/native/scripts/targets.mts") || fail 'could not read the native targets'
[[ -n "$nativeTargets" && "$(sort -u <<< "$nativeTargets")" == "$(sort <<< "$nativeTargets")" ]] &&
	! grep -qvE '^(darwin|linux|win32)-[a-z0-9]+(-(glibc|musl))?$' <<< "$nativeTargets" ||
	fail "unexpected native targets: ${nativeTargets//$'\n'/ }"
targets() {
	echo "$nativeTargets"
}

# The platform archives first: npm must serve each before a package that pins it is published.
archives() {
	local version=$1 hasPro=$2 target
	for target in $(targets); do echo "harperfast-harper-$target-$version.tgz"; done
	echo "harper-$version.tgz"
	echo "harperfast-harper-$version.tgz"
	if [[ "$hasPro" == true ]]; then echo "harperfast-harper-pro-$version.tgz"; fi
}

packageName() {
	local target
	for target in $(targets); do
		if [[ "$1" == "harperfast-harper-$target-"* ]]; then
			echo "@harperfast/harper-$target"
			return
		fi
	done
	case "$1" in
		harperfast-harper-pro-*) echo '@harperfast/harper-pro' ;;
		harperfast-harper-*) echo '@harperfast/harper' ;;
		harper-*) echo harper ;;
	esac
}

checkPlatform() {
	local extracted=$1 target=$2 platform arch libc expected
	[[ "$(cd "$extracted" && find . -type f | sed 's|^\./||' | LC_ALL=C sort | tr '\n' ' ')" == 'LICENSE NOTICE harper.node package.json ' ]] ||
		fail "the $target archive holds $(cd "$extracted" && find . -type f | tr '\n' ' ')"
	IFS=- read -r platform arch libc <<< "$target"
	expected=$(jq -cn --arg os "$platform" --arg cpu "$arch" --arg libc "$libc" \
		'{os: [$os], cpu: [$cpu]} + (if $libc == "" then {} else {libc: [$libc]} end)')
	[[ "$(jq -c '{os, cpu} + (if .libc then {libc} else {} end)' "$extracted/package.json")" == "$expected" ]] ||
		fail "the $target archive is not limited to $target"
}

# Each platform package names the commit it was built from, which must be the release's.
checkPlatformCommits() {
	local dir=$1 version=$2 commit=$3 target gitHead
	for target in $(targets); do
		gitHead=$(tar -xzOf "$dir/harperfast-harper-$target-$version.tgz" package/package.json | jq -r '.gitHead // empty') ||
			fail "could not read the $target archive's manifest"
		[[ "$gitHead" == "$commit" ]] || fail "the $target archive was built from ${gitHead:-an unnamed commit}, not $commit"
	done
}

checkNativePins() {
	local manifest=$1 version=$2 expected
	expected=$(for target in $(targets); do echo "@harperfast/harper-$target=$version"; done | sort)
	[[ "$(jq -r '.optionalDependencies // {} | to_entries[] | select(.key | test("^@harperfast/harper-(darwin|linux|win32)-")) |
		"\(.key)=\(.value)"' "$manifest" | sort)" == "$expected" ]] ||
		fail "$manifest does not pin exactly the platform packages at $version"
}

requireArchives() {
	local dir=$1 version=$2 hasPro=$3 expected actual
	expected=$(archives "$version" "$hasPro" | sort)
	actual=$(cd "$dir" && find . -maxdepth 1 -name '*.tgz' -type f | sed 's|^\./||' | sort)
	if [[ "$expected" != "$actual" ]]; then
		fail "$dir holds [${actual//$'\n'/ }], expected [${expected//$'\n'/ }]"
	fi
}

# sha256 hex, then npm's sha512 SRI, which is what the registry reports as dist.integrity.
digests() {
	node -e '
		const { createHash } = require("node:crypto");
		const bytes = require("node:fs").readFileSync(process.argv[1]);
		console.log(createHash("sha256").update(bytes).digest("hex"), "sha512-" + createHash("sha512").update(bytes).digest("base64"));
	' "$1"
}

command=${1:-}
case "$command" in
	alias)
		[[ $# -eq 3 ]] || fail 'usage: release-packages.sh alias <harper archive> <output archive>'
		source=$(cd "$(dirname "$2")" && pwd -P)/$(basename "$2")
		output=$(cd "$(dirname "$3")" && pwd -P)/$(basename "$3")
		work=$(mktemp -d)
		trap 'rm -rf "$work"' EXIT
		tar -xzf "$source" -C "$work"
		(cd "$work/package" && npm pkg set name=@harperfast/harper)
		tar -czf "$output" -C "$work" package
		;;

	download)
		[[ $# -eq 5 ]] || fail 'usage: release-packages.sh download <tag> <dir> <version> <has-pro>'
		tag=$2 dir=$3
		names=$(archives "$4" "$5")$'\n'release-manifest.json
		patterns=()
		while IFS= read -r name; do patterns+=(--pattern "$name"); done <<< "$names"
		mkdir -p "$dir"
		# GitHub can briefly withhold a just-published draft's assets, or some of them, from the API.
		for attempt in 1 2 3 4 5; do
			missing=
			if gh release download "$tag" --dir "$dir" --clobber "${patterns[@]}"; then
				while IFS= read -r name; do
					if [[ ! -f "$dir/$name" ]]; then missing+=" $name"; fi
				done <<< "$names"
				if [[ -z "$missing" ]]; then exit 0; fi
			fi
			if [[ $attempt -lt 5 ]]; then
				echo "Download attempt $attempt did not get every asset${missing:+ (missing$missing)}; retrying in 15s"
				sleep 15
			fi
		done
		fail "could not download the assets of release $tag${missing:+; missing$missing}"
		;;

	verify)
		[[ $# -eq 4 ]] || fail 'usage: release-packages.sh verify <dir> <version> <has-pro>'
		dir=$2 version=$3 hasPro=$4
		requireArchives "$dir" "$version" "$hasPro"
		work=$(mktemp -d)
		trap 'rm -rf "$work"' EXIT
		for archive in $(archives "$version" "$hasPro"); do
			extracted="$work/${archive%.tgz}"
			mkdir "$extracted"
			tar -xzf "$dir/$archive" -C "$extracted" --strip-components=1
			name=$(jq -r .name "$extracted/package.json")
			packageVersion=$(jq -r .version "$extracted/package.json")
			[[ "$name" == "$(packageName "$archive")" ]] || fail "$archive is $name, not $(packageName "$archive")"
			[[ "$packageVersion" == "$version" ]] || fail "$archive is version $packageVersion, not $version"
			# npm rejects a provenance-signed publish whose package.json names another repository than the one that built it
			repository=$(jq -r '.repository.url? // ""' "$extracted/package.json")
			[[ "$repository" == "$packageRepository" ]] || fail "$archive names repository '$repository', not $packageRepository"
		done
		for target in $(targets); do checkPlatform "$work/harperfast-harper-$target-$version" "$target"; done
		node "$root/build-tools/check-harper-pack.mts" --packed "$work/harper-$version"
		checkNativePins "$work/harper-$version/package.json" "$version"
		harper="$work/harper-$version"
		alias="$work/harperfast-harper-$version"
		[[ "$(jq -S 'del(.name)' "$harper/package.json")" == "$(jq -S 'del(.name)' "$alias/package.json")" ]] ||
			fail "harperfast-harper-$version.tgz's package.json differs from harper's beyond its name"
		rm "$harper/package.json" "$alias/package.json"
		diff -r "$harper" "$alias" > /dev/null ||
			fail "harperfast-harper-$version.tgz holds files that differ from harper-$version.tgz"
		if [[ "$hasPro" == true ]]; then
			node "$root/pro/build-tools/proPackage.mts" check "$work/harperfast-harper-pro-$version"
			checkNativePins "$work/harperfast-harper-pro-$version/package.json" "$version"
		fi
		echo "Release archives for $version: $(archives "$version" "$hasPro" | tr '\n' ' ')- names, versions and contents check out"
		;;

	manifest)
		[[ $# -eq 5 ]] || fail 'usage: release-packages.sh manifest <dir> <version> <commit> <has-pro>'
		dir=$2 version=$3 commit=$4 hasPro=$5
		requireArchives "$dir" "$version" "$hasPro"
		files='{}'
		for archive in $(archives "$version" "$hasPro"); do
			digest=$(digests "$dir/$archive")
			read -r sha256 integrity <<< "$digest"
			files=$(jq -c --arg archive "$archive" --arg name "$(packageName "$archive")" --arg sha256 "$sha256" \
				--arg integrity "$integrity" '. + {($archive): {name: $name, sha256: $sha256, integrity: $integrity}}' <<< "$files")
		done
		checkPlatformCommits "$dir" "$version" "$commit"
		jq -n --arg version "$version" --arg commit "$commit" --argjson hasPro "$hasPro" --argjson files "$files" \
			'{version: $version, commit: $commit, hasPro: $hasPro, files: $files}' > "$dir/release-manifest.json"
		cat "$dir/release-manifest.json"
		;;

	check-manifest)
		[[ $# -eq 5 ]] || fail 'usage: release-packages.sh check-manifest <dir> <version> <commit> <has-pro>'
		dir=$2 version=$3 commit=$4 hasPro=$5
		manifest="$dir/release-manifest.json"
		[[ -f "$manifest" ]] || fail "$manifest is missing"
		requireArchives "$dir" "$version" "$hasPro"
		[[ "$(jq -r .version "$manifest")" == "$version" ]] || fail "the manifest is for $(jq -r .version "$manifest"), not $version"
		[[ "$(jq -r .commit "$manifest")" == "$commit" ]] || fail "the archives were built from $(jq -r .commit "$manifest"), not $commit"
		[[ "$(jq -r .hasPro "$manifest")" == "$hasPro" ]] || fail "the manifest's has-pro is $(jq -r .hasPro "$manifest"), not $hasPro"
		[[ "$(jq -r '.files | keys[]' "$manifest" | sort)" == "$(archives "$version" "$hasPro" | sort)" ]] ||
			fail "the manifest lists [$(jq -r '.files | keys | join(" ")' "$manifest")]"
		for archive in $(archives "$version" "$hasPro"); do
			digest=$(digests "$dir/$archive")
			read -r sha256 _ <<< "$digest"
			[[ "$sha256" == "$(jq -r --arg archive "$archive" '.files[$archive].sha256' "$manifest")" ]] ||
				fail "$archive does not match the manifest's sha256"
		done
		checkPlatformCommits "$dir" "$version" "$commit"
		echo "Release archives for $version match release-manifest.json (commit $commit)"
		;;

	targets) targets ;;

	*) fail 'usage: release-packages.sh alias | download | verify | manifest | check-manifest | targets ...' ;;
esac
