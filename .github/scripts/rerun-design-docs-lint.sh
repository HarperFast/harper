#!/usr/bin/env bash
# Re-runs the Lint run of each open pull request into $BRANCH that changes a design-doc file. Needs GH_TOKEN, GH_REPO and
# BRANCH; exits 1 if any pull request could not be handled. See .github/DESIGN.md for what it skips and why.
set -euo pipefail

pattern='(^|/)(DESIGN|MAP)\.md$|^build-tools/design-docs-ceilings\.json$'
failed=0
reran=' '
base=$(jq -rn --arg branch "$BRANCH" '$branch | @uri')

pulls=$(gh api --paginate "repos/$GH_REPO/pulls?state=open&base=$base&per_page=100" \
	--jq '.[] | "\(.number) \(.head.sha) \(.head.repo.full_name // "-") \(.head.ref)"')
while read -r number sha repo ref; do
	[ -n "$number" ] || continue
	if ! files=$(gh api --paginate "repos/$GH_REPO/pulls/$number/files?per_page=100" --jq '.[].filename'); then
		echo "::warning::#$number: could not list its files"
		failed=1
		continue
	fi
	grep -Eq "$pattern" <<<"$files" || continue
	# A run lists its pull request unless it came from a fork; a fork's runs are matched by branch and repository, and
	# every match is re-run because they cannot be told apart by base. A match still going skips the pull request, and
	# one older than GitHub's 30-day re-run window is left out.
	if ! runs=$(gh api "repos/$GH_REPO/actions/workflows/lint-code.yaml/runs?event=pull_request&head_sha=$sha&per_page=20" |
		jq -r --argjson number "$number" --arg repo "$repo" --arg ref "$ref" '
			(now - 30 * 86400) as $oldest
			| .workflow_runs
			| (map(select(any(.pull_requests[]?; .number == $number)))[:1]) as $own
			| (if ($own | length) > 0 then $own
				else map(select((.pull_requests | length) == 0 and .head_branch == $ref and .head_repository.full_name == $repo)) end) as $matches
			| if any($matches[]; .status != "completed") then empty
				else $matches[] | select(.conclusion != "action_required" and (.created_at | fromdateiso8601) > $oldest) | .id end'); then
		echo "::warning::#$number: could not list its Lint runs"
		failed=1
		continue
	fi
	if [ -z "$runs" ]; then
		echo "#$number: no Lint run to re-run for ${sha:0:10} (none finished, or all older than 30 days), skipped"
		continue
	fi
	for run in $runs; do
		[[ "$reran" == *" $run "* ]] && continue
		if gh api -X POST "repos/$GH_REPO/actions/runs/$run/rerun" --silent; then
			reran+="$run "
			echo "#$number: re-ran Lint run $run"
		else
			echo "::warning::#$number: GitHub refused to re-run Lint run $run; run this workflow again"
			failed=1
		fi
	done
done <<<"$pulls"

exit "$failed"
