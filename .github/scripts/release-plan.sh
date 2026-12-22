#!/usr/bin/env bash
# Decides what a run of release.yaml does, from the event and the checked-out release commit.
#
# Env: EVENT, REF, SHA (github.*), STAGE and DRY_RUN (workflow_dispatch inputs), GH_TOKEN and
# GITHUB_REPOSITORY (reads the GitHub release's state). Writes key=value lines to GITHUB_OUTPUT.
set -euo pipefail

out=${GITHUB_OUTPUT:-/dev/stdout}
fail() {
	echo "::error::$*" >&2
	exit 1
}

case "$EVENT" in
	pull_request) dryRun=true ;;
	workflow_dispatch)
		case "${DRY_RUN:-}" in
			true | false) dryRun=$DRY_RUN ;;
			*) fail "dry-run must be true or false, not '${DRY_RUN:-}'" ;;
		esac
		;;
	push | release) dryRun=false ;;
	*) fail "release.yaml does not handle $EVENT events" ;;
esac

if [[ "$dryRun" == true ]]; then
	prepare=true
	publish=true
elif [[ "$EVENT" == push ]]; then
	prepare=true
	publish=false
elif [[ "$EVENT" == release ]]; then
	prepare=false
	publish=true
else
	case "${STAGE:-}" in
		prepare) prepare=true publish=false ;;
		publish) prepare=false publish=true ;;
		*) fail "stage must be prepare or publish, not '${STAGE:-}'" ;;
	esac
fi

packageVersion=$(jq -r .version package.json)
if [[ "$REF" == refs/tags/* ]]; then
	tag=${REF#refs/tags/}
elif [[ "$dryRun" == true ]]; then
	tag=v$packageVersion
else
	# A draft whose tag does not exist yet would have GitHub create an unsigned tag when it is published.
	fail "a live release runs from its release tag, not $REF; push the tag, or dispatch from it"
fi
# Prereleases are alpha, beta or rc only: the version is also an exact image tag, and an identifier such as
# `-node26` would name a variant of the stable release's images.
if ! [[ "$tag" =~ ^v[0-9]+\.[0-9]+\.[0-9]+(-(alpha|beta|rc)\.[0-9]+)?$ ]]; then
	fail "$tag is not a release tag (vMAJOR.MINOR.PATCH, or vMAJOR.MINOR.PATCH-alpha.N, -beta.N or -rc.N)"
fi
version=${tag#v}
prerelease=false
if [[ -n "${BASH_REMATCH[1]}" ]]; then prerelease=true; fi
if [[ "$packageVersion" != "$version" ]]; then
	fail "package.json is at $packageVersion, but the release is $version"
fi

hasPro=false
if [[ -f pro/package.pro.json ]]; then
	hasPro=true
	proVersion=$(node pro/build-tools/proPackage.mts manifest | jq -r .version)
	if [[ "$proVersion" != "$version" ]]; then
		fail "the Harper Pro manifest is at $proVersion, but the release is $version"
	fi
fi

commit=$(git rev-parse HEAD)
if [[ "$commit" != "$SHA" ]]; then
	fail "checked out $commit, but the event names $SHA"
fi
if tagCommit=$(git rev-parse --verify --quiet "refs/tags/$tag^{commit}"); then
	if [[ "$tagCommit" != "$commit" ]]; then
		message="$tag names $tagCommit, not the commit being released ($commit)"
		if [[ "$dryRun" == true ]]; then echo "::warning::$message"; else fail "$message"; fi
	fi
elif [[ "$dryRun" == false ]]; then
	fail "tag $tag is not in the checkout"
fi

if [[ "$dryRun" == false ]]; then
	status=0
	draft=$(gh release view "$tag" --repo "$GITHUB_REPOSITORY" --json isDraft --jq .isDraft 2>"${RUNNER_TEMP:-/tmp}/release-view.err") || status=$?
	if [[ $status -ne 0 ]]; then
		if grep -q 'release not found' "${RUNNER_TEMP:-/tmp}/release-view.err"; then
			draft=none
		else
			cat "${RUNNER_TEMP:-/tmp}/release-view.err" >&2
			exit "$status"
		fi
	fi
	if [[ "$prepare" == true && "$draft" == false ]]; then
		# A published release is never re-drafted (one created in the GitHub UI with a new tag also pushes the tag).
		echo "::notice::$tag is already published; nothing to prepare"
		prepare=false
	fi
	if [[ "$publish" == true && "$draft" != false ]]; then
		fail "$tag has no published GitHub release to publish from"
	fi
fi

{
	echo "dry-run=$dryRun"
	echo "prepare=$prepare"
	echo "publish=$publish"
	echo "tag=$tag"
	echo "version=$version"
	echo "prerelease=$prerelease"
	echo "has-pro=$hasPro"
	echo "commit=$commit"
} >> "$out"
echo "Release $tag ($commit): prepare=$prepare publish=$publish dry-run=$dryRun has-pro=$hasPro prerelease=$prerelease"
