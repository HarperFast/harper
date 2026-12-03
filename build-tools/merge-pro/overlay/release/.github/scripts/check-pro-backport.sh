#!/usr/bin/env bash
# Check the release tree and the actual commits the workflow will replay, including
# intermediate edits that cancel out of the PR's final diff.
set -euo pipefail
release=$1
pick_shas=$2
base=${3:-}
head=${4:-}
tree=$(git ls-tree -d "origin/$release" -- pro)
if [[ -n "$tree" ]]; then exit 0; fi

paths=$(
  {
    if [[ -n "$head" ]]; then
      git diff --no-renames --name-only "$base" "$head" -- pro/ || exit 1
    fi
    for sha in $pick_shas; do
      git diff-tree --root --diff-merges=first-parent --no-commit-id --no-renames -r --name-only "$sha" -- pro/ || exit 1
    done
  } | LC_ALL=C sort -u
)
if [[ -n "$paths" ]]; then
  echo "::error::Release branch $release has no pro/ directory. Port the Pro changes by hand to the matching $release branch in HarperFast/harper-pro." >&2
  printf '%s\n' "$paths" >&2
  exit 1
fi
