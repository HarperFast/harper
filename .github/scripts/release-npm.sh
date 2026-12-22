#!/usr/bin/env bash
# npm side of a release. Every decision reads the registry afresh: a re-run job must not act on an
# earlier job's view of it.
#
#   release-npm.sh dist-tag <name> <version>              the dist-tag a publish of <version> takes
#   release-npm.sh preflight <name> <version> <archive>   report what publishing would do; fails on a version
#                                                         already published with other contents (DRY_RUN=true: warns)
#   release-npm.sh publish <name> <version> <archive>     publish <version> once, under the throwaway tag only
#   release-npm.sh promote <name> <version>               once the registry serves <version>, point the moving tag
#                                                         it takes at it, then drop the throwaway tag (release.yaml
#                                                         runs this one release at a time)
#   release-npm.sh image-aliases <version>                which floating image tags this release moves: latest,
#                                                         major and minor
#   release-npm.sh check-npm                              fails unless this npm moves dist-tags through trusted
#                                                         publishing
#
# Results go to GITHUB_OUTPUT when it is set. Registry reads fail the script explicitly rather than through
# `set -e`, which bash switches off inside conditions and command substitutions, where an unread
# registry would otherwise look like an empty one.
#
# The registry serves writes late (.github/DESIGN.md). promote waits for its version until
# RELEASE_NPM_SERVE_DEADLINE (epoch seconds; default 30 minutes from now), reading every RELEASE_NPM_POLL_SECONDS,
# and re-reads its tag write after each of RELEASE_NPM_READBACK_DELAYS for at most RELEASE_NPM_READBACK_SECONDS.
set -euo pipefail

beforePublish=false
pollSeconds=${RELEASE_NPM_POLL_SECONDS:-10}
readBackDelays=${RELEASE_NPM_READBACK_DELAYS:-5 10 15 20 20 20}
readBackSeconds=${RELEASE_NPM_READBACK_SECONDS:-90}
# The waits retry a read themselves, so one stalled request must not outlast their budgets.
waitedRead=(--fetch-timeout=30000 --fetch-retries=1)

fail() {
	echo "::error::$*" >&2
	exit 1
}

output() {
	if [[ -n "${GITHUB_OUTPUT:-}" ]]; then echo "$1" >> "$GITHUB_OUTPUT"; fi
}

seconds() {
	[[ "$2" =~ ^[0-9]+$ ]] || fail "$1 is not a whole number of seconds: $2"
}

# Runs a package fetched from the registry, so it gets neither the npm token nor the job's OIDC grant.
sortVersions() {
	env -u ACTIONS_ID_TOKEN_REQUEST_URL -u ACTIONS_ID_TOKEN_REQUEST_TOKEN NODE_AUTH_TOKEN='' npx --yes semver@7.8.5 "$@"
}

# Sets viewed to `npm view <name> <field> --json`. Before publishing (preflight, publish), a platform package
# a release has not created yet reads E404, which leaves viewed empty. Any other package, any other command
# and any other failure return non-zero: reading an existing package as empty would let a moving tag go backwards.
# npm 11 prints an object result bare, and npm 12.2 inside a one-element array. Every JSON read goes through here,
# so the callers see the bare object; an array result, such as versions, holds no object and stays as it is. Output
# that is not one whole JSON value is no read: several values fail here, and a value cut short is left for the callers.
viewPackage() {
	local errors status=0 unwrapped
	errors=$(mktemp)
	viewed=$(npm view "$@" --json 2> "$errors") || status=$?
	if jq -se 'length > 1' <<< "$viewed" > /dev/null 2>&1; then
		cat "$errors" >&2
		rm -f "$errors"
		echo "npm view $* printed more than one JSON value: $viewed" >&2
		return 1
	fi
	if unwrapped=$(jq -sce 'if length == 1 and (.[0] | type) == "array" and (.[0] | length) == 1 and (.[0][0] | type) == "object" then .[0][0] else empty end' <<< "$viewed" 2> /dev/null); then
		viewed=$unwrapped
	fi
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
	highest=$(sortVersions "$version" "$other" | tail -1) || fail "could not compare $version with $other"
	[[ "$highest" == "$version" ]]
}

readVersions() {
	viewPackage "$1" versions || fail "could not read the versions of $1"
	versions=${viewed:-'[]'}
}

# Prints whether versions lists <version>; npm prints a package's only version as a bare string.
listsVersion() {
	jq -r --arg version "$1" '(if type == "array" then . else [.] end) | index($version) != null' <<< "$versions" 2> /dev/null
}

# A failed read is no evidence either way, so it is waited through. Every call reads at least once.
awaitVersion() {
	local name=$1 version=$2 deadline=${RELEASE_NPM_SERVE_DEADLINE:-$(($(date +%s) + 1800))} listed lastRead remaining reads=0
	seconds RELEASE_NPM_SERVE_DEADLINE "$deadline"
	seconds RELEASE_NPM_POLL_SECONDS "$pollSeconds"
	while true; do
		reads=$((reads + 1))
		lastRead='its last read failed'
		if viewPackage "$name" versions "${waitedRead[@]}"; then
			versions=${viewed:-'[]'}
			if listed=$(listsVersion "$version"); then
				if [[ "$listed" == true ]]; then return; fi
				lastRead="its last read lists no $version"
			else
				lastRead="its last read was unreadable: $versions"
			fi
		fi
		remaining=$((deadline - $(date +%s)))
		# A name reached after a shared deadline still gets three reads, so one failed read cannot fail it.
		if ((remaining <= 0 && reads >= 3)); then
			fail "the registry does not serve $name@$version by the deadline for this job ($lastRead); npm publish returns before the registry lists a version, so re-run this job once \`npm view $name@$version version\` prints it"
		fi
		sleep $((remaining > 0 && remaining < pollSeconds ? remaining : pollSeconds))
	done
}

# <line> is X.Y or X. A stable release compares only with stable ones.
newestOfLine() {
	local line=$1 stable=$2 candidates
	candidates=$(jq -r --arg prefix "$line." --argjson stable "$stable" \
		'(if type == "array" then . else [.] end)[] | select(startswith($prefix) and (($stable and contains("-")) | not))' <<< "$versions") ||
		fail "unreadable versions: $versions"
	if [[ -n "$candidates" ]]; then
		# shellcheck disable=SC2086 # one argument per version
		sortVersions $candidates | tail -1 || fail "could not sort the versions of line $line"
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
	listed=$(listsVersion "$version") || fail "unreadable versions of $name: $versions"
	if [[ "$listed" != true ]]; then
		registryState=absent
		return
	fi
	remote=$(npm view "$name@$version" dist.integrity) || fail "could not read the integrity of $name@$version"
	localIntegrity=$(node -e 'console.log("sha512-" + require("node:crypto").createHash("sha512").update(require("node:fs").readFileSync(process.argv[1])).digest("base64"))' "$archive") ||
		fail "could not read $archive"
	if [[ "$remote" == "$localIntegrity" ]]; then registryState=published; else registryState=conflict; fi
}

# Sets distTagErrors.
distTag() {
	local errors status=0
	errors=$(mktemp)
	npm dist-tag "$@" 2> "$errors" || status=$?
	distTagErrors=$(< "$errors")
	rm -f "$errors"
	if [[ -n "$distTagErrors" ]]; then printf '%s\n' "$distTagErrors" >&2; fi
	return "$status"
}

failDistTag() {
	local what=$1 name=$2 code
	code=$(grep -oE 'code E40[13]' <<< "$distTagErrors" | head -1) || true
	code=${code#code }
	if [[ -z "$code" ]]; then
		fail "could not $what"
	# Older setup-node releases export this placeholder when a step is given no token.
	elif [[ -z "${NODE_AUTH_TOKEN+set}" || "$NODE_AUTH_TOKEN" == XXXXX-XXXXX-XXXXX-XXXXX ]]; then
		fail "npm refused to $what ($code). This step authenticates through trusted publishing: on npmjs.com, $name needs a trusted publisher for HarperFast/harper, workflow release.yaml, environment release-npm, with Allow npm dist-tag. Fix that there, then re-run this job."
	elif [[ -z "$NODE_AUTH_TOKEN" ]]; then
		fail "npm refused to $what ($code). This step authenticates with NPM_TOKEN, which is empty: set it in the release-npm environment, then re-run this job."
	fi
	fail "npm refused to $what ($code). This step authenticates with NPM_TOKEN: on npmjs.com, it must be a valid token that $name's access settings let write to it, and a trusted publisher on $name, which npm prefers, needs Allow npm dist-tag. Fix that there, then re-run this job."
}

dropThrowawayTag() {
	local name=$1 version=$2 present
	readDistTags "$name"
	present=$(jq -r --arg tag "tmp-publish-$version" 'has($tag)' <<< "$distTags") || fail "unreadable dist-tags: $distTags"
	if [[ "$present" == true ]] && ! distTag rm "$name" "tmp-publish-$version"; then
		# npm reads the tags afresh before removing one, so it can find gone a tag a lagging read still lists.
		if grep -qF "tmp-publish-$version is not a dist-tag on $name" <<< "$distTagErrors"; then
			echo "dist-tag tmp-publish-$version of $name was already removed"
		else
			failDistTag "remove dist-tag tmp-publish-$version from $name" "$name"
		fi
	fi
}

# Sets current. The registry serves a tag write late, so a read ours still advances is read again.
readBack() {
	local name=$1 version=$2 tag=$3 delay started=$SECONDS elapsed lastRead valueRead=
	seconds RELEASE_NPM_READBACK_SECONDS "$readBackSeconds"
	# shellcheck disable=SC2086 # one word per delay
	for delay in $readBackDelays ''; do
		lastRead='its last read failed'
		if viewPackage "$name" dist-tags "${waitedRead[@]}"; then
			distTags=${viewed:-'{}'}
			if current=$(jq -er --arg tag "$tag" 'if has($tag) then .[$tag] else "" end | strings |
				select(. == "" or test("^[0-9]+\\.[0-9]+\\.[0-9]+(-[0-9A-Za-z.-]+)?(\\+[0-9A-Za-z.-]+)?$"))' <<< "$distTags" 2> /dev/null); then
				if [[ "$current" == "$version" ]] || ! advances "$version" "$current"; then return; fi
				valueRead="it read ${current:-no version}"
				lastRead=$valueRead
			else
				lastRead="its last read was unreadable: $distTags"
			fi
		fi
		if [[ -n "$valueRead" && "$lastRead" != "$valueRead" ]]; then lastRead+="; before that, $valueRead"; fi
		elapsed=$((SECONDS - started))
		if [[ -z "$delay" ]] || ((elapsed >= readBackSeconds)); then break; fi
		seconds RELEASE_NPM_READBACK_DELAYS "$delay"
		sleep $((delay < readBackSeconds - elapsed ? delay : readBackSeconds - elapsed))
	done
	fail "dist-tag $tag of $name is not at $version or newer $((SECONDS - started)) s after this run set it ($lastRead)"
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
		awaitVersion "$name" "$version"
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
			distTag add "$name@$version" "$selectedTag" ||
				failDistTag "point dist-tag $selectedTag of $name at $version" "$name"
			readBack "$name" "$version" "$selectedTag"
			if [[ "$current" != "$version" ]]; then
				output "tag=no moving tag"
				echo "$name's $selectedTag moved on to the newer $current right after this run set it"
				exit 0
			fi
		fi
		output "tag=$selectedTag"
		echo "$name@$version: dist-tag $selectedTag"
		;;

	check-npm)
		[[ $# -eq 1 ]] || fail 'usage: release-npm.sh check-npm'
		npmVersion=$(npm --version) || fail 'could not run npm --version'
		[[ "$npmVersion" =~ ^[0-9]+\.[0-9]+\.[0-9]+(-.*)?$ ]] || fail "npm --version printed no version: '$npmVersion'"
		IFS=. read -r major minor _ <<< "$npmVersion"
		# npm/cli#10038: npm exchanges the job's OIDC token for `npm dist-tag` from 11.21.0 and 12.2.0.
		if [[ "$npmVersion" == *-* ]] || ! ((major == 11 && minor >= 21 || major == 12 && minor >= 2 || major > 12)); then
			fail "npm $npmVersion cannot move dist-tags through trusted publishing, which needs npm ^11.21.0 or >=12.2.0"
		fi
		echo "npm $npmVersion moves dist-tags through trusted publishing"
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

	*) fail 'usage: release-npm.sh dist-tag | preflight | publish | promote | image-aliases | check-npm ...' ;;
esac
