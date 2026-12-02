#!/usr/bin/env bash
#   release-image-tags.sh <image> <version> <commit> <variant>
#
# Tags one variant of a Docker Hub repository's images for a release. A variant is
# `suffix=<suffix>,plain=<true|false>,latest=<true|false>,digests=<dir>,platforms=<n>`: its tags carry the suffix
# (`-node26`, `-pc`, or none); `plain` also gives it the unsuffixed tags, and `latest` gives a suffixed variant
# `latest<suffix>`. <dir> holds one empty file per platform image of the variant, named by its sha256 digest.
# LATEST, MAJOR and MINOR (release-npm.sh image-aliases) say which floating tags this release moves.
#
# Only the index of this run's checked digests is promoted. An exact-version tag is never moved, since someone may
# have pulled it: one that already exists must name that same index (a re-run), or the variant is refused.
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

tagsFor() {
	local suffix=$1 withLatest=$2
	echo "$version$suffix"
	if [[ "${MINOR:?}" == true ]]; then echo "$minor$suffix"; fi
	if [[ "${MAJOR:?}" == true ]]; then echo "$major$suffix"; fi
	if [[ "${LATEST:?}" == true && "$withLatest" == true ]]; then echo "latest$suffix"; fi
	echo "sha-${commit:0:7}$suffix"
}

tagVariant() {
	local suffix=$1 plain=$2 latest=$3 digests=$4 platforms=$5 tags exacts=() sources=() expected raw status args=() errors
	tags=$(tagsFor "$suffix" "$([[ -z "$suffix" || "$latest" == true ]] && echo true || echo false)")
	exacts+=("$version$suffix")
	if [[ "$plain" == true && -n "$suffix" ]]; then
		tags+=$'\n'$(tagsFor '' true)
		exacts+=("$version")
	fi
	for digest in "$digests"/*; do
		if [[ -f "$digest" ]]; then sources+=("$image@sha256:$(basename "$digest")"); fi
	done
	[[ ${#sources[@]} -eq $platforms ]] ||
		fail "$digests holds ${#sources[@]} platform images for $image$suffix, expected $platforms"
	# Byte for byte: equal bytes are the same digest, so re-creating the tag below leaves it where it is.
	expected=$(docker buildx imagetools create --dry-run "${sources[@]}") ||
		fail "could not compose the index of $image$suffix"
	errors=$(mktemp)
	for exact in "${exacts[@]}"; do
		status=0
		raw=$(docker buildx imagetools inspect --raw "$image:$exact" 2> "$errors") || status=$?
		if [[ $status -eq 0 ]]; then
			[[ "$raw" == "$expected" ]] ||
				fail "$image:$exact already names another image than this run's checked digests; refusing to tag $image$suffix"
		elif ! grep -qiE 'not found|manifest unknown' "$errors"; then
			cat "$errors" >&2
			fail "could not tell whether $image:$exact exists"
		fi
	done
	for tag in $tags; do args+=(-t "$image:$tag"); done
	docker buildx imagetools create "${args[@]}" "${sources[@]}"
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
