#!/usr/bin/env bash
# npm side of a release. Every decision reads the registry afresh: a re-run job must not act on an
# earlier job's view of it.
#
#   release-npm.sh dist-tag <name> <version>              the dist-tag a publish of <version> takes
#   release-npm.sh preflight <name> <version> <archive>   report what publishing would do; fails on a version
#                                                         already published with other contents (DRY_RUN=true: warns)
#   release-npm.sh publish <name> <version> <archive>     publish <version> once, under the throwaway tag only
#   release-npm.sh promote <name> <version>               point the moving tag it takes at it, then drop the
#                                                         throwaway tag (release.yaml runs this one release at a time)
#   release-npm.sh image-aliases <version>                which floating image tags this release moves: latest,
#                                                         major and minor
#
# Results go to GITHUB_OUTPUT when it is set. Registry reads fail the script explicitly rather than through
# `set -e`, which bash switches off inside conditions and command substitutions, where an unread
# registry would otherwise look like an empty one.
set -euo pipefail

beforePublish=false

fail() {
	echo "::error::$*" >&2
	exit 1
}

output() {
	if [[ -n "${GITHUB_OUTPUT:-}" ]]; then echo "$1" >> "$GITHUB_OUTPUT"; fi
}

# Sets viewed to `npm view <name> <field> --json`. Before publishing (preflight, publish), a platform package
# a release has not created yet reads E404, which leaves viewed empty. Any other package, any other command
# and any other failure return non-zero: reading an existing package as empty would let a moving tag go backwards.
viewPackage() {
	local errors status=0
	errors=$(mktemp)
	viewed=$(npm view "$@" --json 2> "$errors") || status=$?
	if [[ $status -ne 0 ]] && ! [[ "$beforePublish" == true && "$1" =~ ^@harperfast/harper-(darwin|linux|win32)- &&
		"$(jq -r '.error.code? // empty' <<< "$viewed" 2> /dev/null)" == E404 ]]; then
		cat "$errors" >&2
		rm -f "$errors"
		return 1
	fi
	rm -f "$errors"
	if [[ $status -ne 0 ]]; then viewed=; fi
}

# Sets distTags. The whole map in one call: a per-tag lookup reports E404 both for an absent tag and for a
# 404 on the package, and reading the second as the first would hand `latest` to an older release.
readDistTags() {
	viewPackage "$1" dist-tags || fail "could not read the dist-tags of $1"
	distTags=${viewed:-'{}'}
}

taggedVersion() {
	jq -r --arg tag "$1" '.[$tag] // ""' <<< "$distTags" || fail "unreadable dist-tags: $distTags"
}

# Sort and take the last rather than a `-r '>x'` range: ranges exclude prereleases outside their own x.y.z,
# so a range reads 5.4.0-beta.1 as losing to 5.3.0-beta.4 and `next` would never leave the older line.
advances() {
	local version=$1 other=$2 highest
	if [[ -z "$other" ]]; then
		return 0
	fi
	highest=$(NODE_AUTH_TOKEN='' npx --yes semver@7.8.5 "$version" "$other" | tail -1) || fail "could not compare $version with $other"
	[[ "$highest" == "$version" ]]
}

readVersions() {
	viewPackage "$1" versions || fail "could not read the versions of $1"
	versions=${viewed:-'[]'}
}

# <line> is X.Y or X. A stable release compares only with stable ones.
newestOfLine() {
	local line=$1 stable=$2 candidates
	candidates=$(jq -r --arg prefix "$line." --argjson stable "$stable" \
		'(if type == "array" then . else [.] end)[] | select(startswith($prefix) and (($stable and contains("-")) | not))' <<< "$versions") ||
		fail "unreadable versions: $versions"
	if [[ -n "$candidates" ]]; then
		# shellcheck disable=SC2086 # one argument per version
		NODE_AUTH_TOKEN='' npx --yes semver@7.8.5 $candidates | tail -1 || fail "could not sort the versions of line $line"
	fi
}

# Sets selectedTag. npm applies `--tag` unconditionally, so nothing but this keeps a moving tag from going
# backwards when release lines publish out of order.
selectTag() {
	local name=$1 version=$2 baseTag lineTag baseVersion lineVersion line stable=true
	readDistTags "$name"
	if [[ "$version" == *-* ]]; then
		baseTag=next
		stable=false
	else
		baseTag=latest
	fi
	line=$(cut -d. -f1,2 <<< "$version")
	lineTag=$baseTag-$line
	baseVersion=$(taggedVersion "$baseTag")
	lineVersion=$(taggedVersion "$lineTag")
	# A line gets its tag only once a newer line takes the base tag, so an absent line tag is not an empty line:
	# compare with the newest version the line has shipped, or a late patch would move its floating tags back.
	if [[ -z "$lineVersion" ]]; then
		readVersions "$name"
		lineVersion=$(newestOfLine "$line" "$stable") || exit 1
	fi
	if advances "$version" "$baseVersion"; then
		selectedTag=$baseTag
	elif advances "$version" "$lineVersion"; then
		selectedTag=$lineTag
	else
		# promote removes it again: neither moving tag may point at this version.
		selectedTag=tmp-publish-$version
	fi
}

# Sets registryState. conflict: that version is on the registry with other bytes.
readState() {
	local name=$1 version=$2 archive=$3 listed remote localIntegrity
	readVersions "$name"
	listed=$(jq -r --arg version "$version" '(if type == "array" then . else [.] end) | index($version) != null' <<< "$versions") ||
		fail "unreadable versions of $name: $versions"
	if [[ "$listed" != true ]]; then
		registryState=absent
		return
	fi
	remote=$(npm view "$name@$version" dist.integrity) || fail "could not read the integrity of $name@$version"
	localIntegrity=$(node -e 'console.log("sha512-" + require("node:crypto").createHash("sha512").update(require("node:fs").readFileSync(process.argv[1])).digest("base64"))' "$archive") ||
		fail "could not read $archive"
	if [[ "$remote" == "$localIntegrity" ]]; then registryState=published; else registryState=conflict; fi
}

dropThrowawayTag() {
	local name=$1 version=$2 present
	readDistTags "$name"
	present=$(jq -r --arg tag "tmp-publish-$version" 'has($tag)' <<< "$distTags") || fail "unreadable dist-tags: $distTags"
	if [[ "$present" == true ]]; then
		npm dist-tag rm "$name" "tmp-publish-$version" || fail "could not remove dist-tag tmp-publish-$version from $name"
	fi
}

command=${1:-}
case "$command" in
	dist-tag)
		[[ $# -eq 3 ]] || fail 'usage: release-npm.sh dist-tag <name> <version>'
		selectTag "$2" "$3"
		echo "$selectedTag"
		;;

	preflight)
		[[ $# -eq 4 ]] || fail 'usage: release-npm.sh preflight <name> <version> <archive>'
		beforePublish=true
		readState "$2" "$3" "$4"
		selectTag "$2" "$3"
		echo "$2@$3: $registryState; a publish now takes dist-tag $selectedTag"
		if [[ "$registryState" == conflict ]]; then
			message="$2@$3 is already on the registry with other contents than $4"
			if [[ "${DRY_RUN:-false}" == true ]]; then echo "::warning::$message"; else fail "$message"; fi
		fi
		;;

	publish)
		[[ $# -eq 4 ]] || fail 'usage: release-npm.sh publish <name> <version> <archive>'
		beforePublish=true
		name=$2 version=$3 archive=$4
		readState "$name" "$version" "$archive"
		if [[ "$registryState" == conflict ]]; then
			fail "$name@$version is already on the registry with other contents than $archive"
		fi
		if [[ "$registryState" == published ]]; then
			echo "$name@$version is already published with these contents"
			exit 0
		fi
		echo "Publishing $name@$version"
		if ! npm publish "$archive" --access=public --tag="tmp-publish-$version" --provenance; then
			# A publish can be committed and still report failure.
			readState "$name" "$version" "$archive"
			[[ "$registryState" == published ]] || fail "npm publish of $name@$version failed"
			echo "$name@$version is on the registry despite the reported failure"
		fi
		;;

	promote)
		[[ $# -eq 3 ]] || fail 'usage: release-npm.sh promote <name> <version>'
		name=$2 version=$3
		onExit() {
			local status=$?
			trap - EXIT
			dropThrowawayTag "$name" "$version"
			exit "$status"
		}
		trap onExit EXIT
		selectTag "$name" "$version"
		if [[ "$selectedTag" == tmp-publish-* ]]; then
			output "tag=no moving tag"
			echo "$name@$version: no moving tag points at it"
			exit 0
		fi
		readDistTags "$name"
		current=$(taggedVersion "$selectedTag")
		# Release workflows at older tags write outside release.yaml's serialized promotion.
		if [[ "$current" != "$version" ]] && ! advances "$version" "$current"; then
			output "tag=no moving tag"
			echo "$name's $selectedTag already points at the newer $current; leaving it"
			exit 0
		elif [[ "$current" != "$version" ]]; then
			npm dist-tag add "$name@$version" "$selectedTag"
			readDistTags "$name"
			current=$(taggedVersion "$selectedTag")
			if [[ "$current" != "$version" ]] && advances "$version" "$current"; then
				fail "dist-tag $selectedTag of $name is at $current after this run set it to $version"
			elif [[ "$current" != "$version" ]]; then
				output "tag=no moving tag"
				echo "$name's $selectedTag moved on to the newer $current right after this run set it"
				exit 0
			fi
		fi
		output "tag=$selectedTag"
		echo "$name@$version: dist-tag $selectedTag"
		;;

	image-aliases)
		[[ $# -eq 2 ]] || fail 'usage: release-npm.sh image-aliases <version>'
		latest=false
		major=false
		minor=false
		if [[ "$2" != *-* ]]; then
			selectTag harper "$2"
			case "$selectedTag" in
				# Taking `latest` makes it the newest of its major; a version awaiting promotion does not veto that.
				latest) latest=true major=true minor=true ;;
				latest-*) minor=true ;;
			esac
			# A newer patch of the line is also a newer version of the major, so the major moves only with the minor.
			if [[ "$major" == false && "$minor" == true ]]; then
				readVersions harper
				newestOfMajor=$(newestOfLine "${2%%.*}" true) || exit 1
				if [[ "$newestOfMajor" == "$2" ]]; then major=true; fi
			fi
		fi
		output "latest=$latest"
		output "major=$major"
		output "minor=$minor"
		echo "$2 moves the image tags latest: $latest, major: $major, minor: $minor"
		;;

	*) fail 'usage: release-npm.sh dist-tag | preflight | publish | promote | image-aliases ...' ;;
esac
