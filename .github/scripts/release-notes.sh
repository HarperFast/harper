#!/usr/bin/env bash
# Prints the GitHub release body for <tag> at HEAD: the first-parent log since the previous release, which
# on main is one line per merged pull request. A stable release starts from the previous stable one, so
# 5.5.0 lists everything since 5.4.x rather than since 5.5.0-rc.2.
#
#   release-notes.sh <tag> <has-pro>      (GITHUB_SERVER_URL and GITHUB_REPOSITORY build the compare link)
set -euo pipefail

[[ $# -eq 2 ]] || {
	echo 'usage: release-notes.sh <tag> <has-pro>' >&2
	exit 1
}
tag=$1
hasPro=$2
# GitHub refuses a release body over 125,000 characters.
limit=120000

if [[ "$tag" == *-* ]]; then
	previous=$(git describe --tags --abbrev=0 --match 'v[0-9]*' HEAD^ 2> /dev/null) || previous=
else
	previous=$(git describe --tags --abbrev=0 --match 'v[0-9]*' --exclude '*-*' HEAD^ 2> /dev/null) || previous=
fi
if [[ -n "$previous" ]]; then
	commits=$(git log --first-parent --format=%H "$previous..HEAD")
else
	commits=$(git log --first-parent --format=%H -n 50 HEAD)
fi

harper=
pro=
for commit in $commits; do
	subject=$(git log -1 --format=%s "$commit")
	if [[ "$subject" == "Release v"* ]]; then continue; fi
	# Pro-only means every path the commit changed against its first parent is under pro/.
	changed=
	if [[ "$hasPro" == true ]] && git rev-parse --verify --quiet "$commit^1" > /dev/null; then
		changed=$(git diff --name-only "$commit^1" "$commit")
	fi
	if [[ -n "$changed" ]] && ! grep -qv '^pro/' <<< "$changed"; then
		pro+="- $subject"$'\n'
	else
		harper+="- $subject"$'\n'
	fi
done

if [[ "$hasPro" == true ]]; then
	body=$(printf '## Harper\n\n%s\n## Harper Pro\n\n%s' "${harper:-- None}" "${pro:-- None}")
else
	body=$(printf "## What's Changed\n\n%s" "$harper")
fi
footer=
if [[ -n "$previous" ]]; then
	footer="**Full Changelog**: ${GITHUB_SERVER_URL:-https://github.com}/${GITHUB_REPOSITORY:-HarperFast/harper}/compare/$previous...$tag"
fi
if ((${#body} + ${#footer} > limit)); then
	body="${body:0:$((limit - ${#footer} - 200))}"
	body="${body%$'\n'*}"$'\n\n'"_The list is cut short; the full changelog has every change._"
fi
printf '%s\n\n%s\n' "$body" "$footer"
