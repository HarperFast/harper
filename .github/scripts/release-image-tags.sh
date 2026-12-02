#!/usr/bin/env bash
# Tags one image set of a release on Docker Hub.
#
#   release-image-tags.sh <image> <digest dir> <platform count> <exact tag>...
#
# DOCKER_METADATA_OUTPUT_JSON (docker/metadata-action) lists every tag to write, the exact-version tags among
# them. <digest dir> holds one empty file per platform image this run pushed, named by its sha256 digest.
#
# An exact-version tag is never moved: once it exists, someone may have pulled it. When one already exists, the
# other tags are pointed at that index and this run's digests are ignored, so a recovery run that had to rebuild
# can only fill in tags nobody has pulled.
set -euo pipefail

fail() {
	echo "::error::$*" >&2
	exit 1
}

[[ $# -ge 4 ]] || fail 'usage: release-image-tags.sh <image> <digest dir> <platform count> <exact tag>...'
image=$1
digests=$2
platforms=$3
shift 3

tags=$(jq -r '.tags[]' <<< "${DOCKER_METADATA_OUTPUT_JSON:?DOCKER_METADATA_OUTPUT_JSON is not set}")
existing=()
index=
for exact in "$@"; do
	grep -qxF "$image:$exact" <<< "$tags" || fail "the tags to write do not include $image:$exact"
	status=0
	raw=$(docker buildx imagetools inspect --raw "$image:$exact" 2>&1) || status=$?
	if [[ $status -eq 0 ]]; then
		if [[ ${#existing[@]} -gt 0 && "$raw" != "$index" ]]; then
			fail "$image:${existing[0]} and $image:$exact already name different images"
		fi
		existing+=("$exact")
		index=$raw
	elif ! grep -qiE 'not found|manifest unknown' <<< "$raw"; then
		echo "$raw" >&2
		fail "could not tell whether $image:$exact exists"
	fi
done

args=()
if [[ ${#existing[@]} -gt 0 ]]; then
	source="$image:${existing[0]}"
	echo "$source already exists; pointing the other tags at it"
	for tag in $tags; do
		keep=false
		for exact in "${existing[@]}"; do
			if [[ "$tag" == "$image:$exact" ]]; then keep=true; fi
		done
		if [[ "$keep" == false ]]; then args+=(-t "$tag"); fi
	done
	if [[ ${#args[@]} -gt 0 ]]; then
		docker buildx imagetools create "${args[@]}" "$source"
	fi
else
	sources=()
	for digest in "$digests"/*; do
		if [[ -f "$digest" ]]; then sources+=("$image@sha256:$(basename "$digest")"); fi
	done
	[[ ${#sources[@]} -eq $platforms ]] || fail "$digests holds ${#sources[@]} platform images for $image, expected $platforms"
	for tag in $tags; do args+=(-t "$tag"); done
	docker buildx imagetools create "${args[@]}" "${sources[@]}"
fi
for exact in "$@"; do
	docker buildx imagetools inspect "$image:$exact"
done
