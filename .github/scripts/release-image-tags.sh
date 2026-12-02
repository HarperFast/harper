#!/usr/bin/env bash
# Tags one image set of a release on Docker Hub.
#
#   release-image-tags.sh <image> <exact tag> <digest dir> <platform count>
#
# DOCKER_METADATA_OUTPUT_JSON (docker/metadata-action) lists every tag to write, the exact tag among them.
# <digest dir> holds one empty file per platform image this run pushed, named by its sha256 digest.
#
# The exact-version tag is never moved: once it exists, someone may have pulled it. A re-run finds it and
# points only the other tags at that existing index, ignoring this run's digests, so a recovery run that had
# to rebuild can only fill in tags nobody has pulled.
set -euo pipefail

fail() {
	echo "::error::$*" >&2
	exit 1
}

[[ $# -eq 4 ]] || fail 'usage: release-image-tags.sh <image> <exact tag> <digest dir> <platform count>'
image=$1
exact="$image:$2"
digests=$3
platforms=$4

tags=$(jq -r '.tags[]' <<< "${DOCKER_METADATA_OUTPUT_JSON:?DOCKER_METADATA_OUTPUT_JSON is not set}")
grep -qxF "$exact" <<< "$tags" || fail "the tags to write do not include $exact"

status=0
inspected=$(docker buildx imagetools inspect "$exact" 2>&1) || status=$?
if [[ $status -eq 0 ]]; then
	echo "$exact already exists; pointing the other tags at it"
	args=()
	for tag in $tags; do
		if [[ "$tag" != "$exact" ]]; then args+=(-t "$tag"); fi
	done
	if [[ ${#args[@]} -gt 0 ]]; then
		docker buildx imagetools create "${args[@]}" "$exact"
	fi
elif grep -qiE 'not found|manifest unknown' <<< "$inspected"; then
	sources=()
	for digest in "$digests"/*; do
		if [[ -f "$digest" ]]; then sources+=("$image@sha256:$(basename "$digest")"); fi
	done
	[[ ${#sources[@]} -eq $platforms ]] || fail "$digests holds ${#sources[@]} platform images for $image, expected $platforms"
	args=()
	for tag in $tags; do args+=(-t "$tag"); done
	docker buildx imagetools create "${args[@]}" "${sources[@]}"
else
	echo "$inspected" >&2
	fail "could not tell whether $exact exists"
fi
docker buildx imagetools inspect "$exact"
