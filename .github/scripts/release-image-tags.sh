#!/usr/bin/env bash
#   release-image-tags.sh <image> <version> <commit> <variant>
#
# Tags one variant of a Docker Hub repository's images for a release. A variant is
# `suffix=<suffix>,plain=<true|false>,latest=<true|false>,digests=<dir>,platforms=<n>`: its tags carry the suffix
# (`-node26`, `-pc`, or none); `plain` also gives it the unsuffixed tags, and `latest` gives a suffixed variant
# `latest<suffix>`. <dir> holds one empty file per platform image of the variant, named by its sha256 digest.
# LATEST, MAJOR and MINOR (release-npm.sh image-aliases) say which floating tags this release moves.
#
# An exact-version tag is never moved: once it exists, someone may have pulled it. When one already exists, the
# variant's other tags are pointed at that index and this run's digests are ignored, so a recovery run that had to
# rebuild can only fill in tags nobody has pulled.
set -euo pipefail

fail() {
	echo "::error::$*" >&2
	exit 1
}

[[ $# -eq 4 ]] || fail 'usage: release-image-tags.sh <image> <version> <commit> <variant>'
image=$1
version=$2
commit=$3
major=${version%%.*}
rest=${version#*.}
minor=$major.${rest%%.*}

# The tags of one suffix: the exact version first.
tagsFor() {
	local suffix=$1 withLatest=$2
	echo "$version$suffix"
	if [[ "${MINOR:?}" == true ]]; then echo "$minor$suffix"; fi
	if [[ "${MAJOR:?}" == true ]]; then echo "$major$suffix"; fi
	if [[ "${LATEST:?}" == true && "$withLatest" == true ]]; then echo "latest$suffix"; fi
	echo "sha-${commit:0:7}$suffix"
}

tagVariant() {
	local suffix=$1 plain=$2 latest=$3 digests=$4 platforms=$5 tags exacts=() existing=() index='' raw status args=() keep
	tags=$(tagsFor "$suffix" "$([[ -z "$suffix" || "$latest" == true ]] && echo true || echo false)")
	exacts+=("$version$suffix")
	if [[ "$plain" == true && -n "$suffix" ]]; then
		tags+=$'\n'$(tagsFor '' true)
		exacts+=("$version")
	fi
	for exact in "${exacts[@]}"; do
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
	if [[ ${#existing[@]} -gt 0 ]]; then
		echo "$image:${existing[0]} already exists; pointing the other tags at it"
		for tag in $tags; do
			keep=false
			for exact in "${existing[@]}"; do
				if [[ "$tag" == "$exact" ]]; then keep=true; fi
			done
			if [[ "$keep" == false ]]; then args+=(-t "$image:$tag"); fi
		done
		if [[ ${#args[@]} -gt 0 ]]; then
			docker buildx imagetools create "${args[@]}" "$image:${existing[0]}"
		fi
	else
		local sources=()
		for digest in "$digests"/*; do
			if [[ -f "$digest" ]]; then sources+=("$image@sha256:$(basename "$digest")"); fi
		done
		[[ ${#sources[@]} -eq $platforms ]] ||
			fail "$digests holds ${#sources[@]} platform images for $image$suffix, expected $platforms"
		for tag in $tags; do args+=(-t "$image:$tag"); done
		docker buildx imagetools create "${args[@]}" "${sources[@]}"
	fi
	for exact in "${exacts[@]}"; do
		docker buildx imagetools inspect "$image:$exact"
	done
}

suffix='' plain=false latest=false digests='' platforms=''
IFS=, read -r -a fields <<< "$4"
for field in "${fields[@]}"; do
	case "${field%%=*}" in
		suffix) suffix=${field#*=} ;;
		plain) plain=${field#*=} ;;
		latest) latest=${field#*=} ;;
		digests) digests=${field#*=} ;;
		platforms) platforms=${field#*=} ;;
		*) fail "unknown variant field in $4" ;;
	esac
done
[[ -n "$digests" && -n "$platforms" ]] || fail "variant $4 needs digests and platforms"
tagVariant "$suffix" "$plain" "$latest" "$digests" "$platforms"
