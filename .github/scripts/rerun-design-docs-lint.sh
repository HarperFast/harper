#!/usr/bin/env bash
# Re-runs the latest finished Lint run of each open pull request into $BRANCH that changes a design-doc file, so its
# budget check measures it against the tip $BRANCH has now. A run still going is skipped: the check is its last step.
# A stale map reference in a code-only pull request is left to Lint on $BRANCH. Needs GH_TOKEN, GH_REPO and BRANCH;
# exits 1 if any pull request could not be handled.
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
	# Pull requests can share a head commit. A run lists its pull request unless it came from a fork; a fork's runs are
	# matched by branch and repository, and every match is re-run because they cannot be told apart by base.
	if ! runs=$(gh api "repos/$GH_REPO/actions/workflows/lint-code.yaml/runs?event=pull_request&head_sha=$sha&per_page=20" |
		jq -r --argjson number "$number" --arg repo "$repo" --arg ref "$ref" '
			.workflow_runs
			| (map(select(any(.pull_requests[]?; .number == $number)))[:1]) as $own
			| (if ($own | length) > 0 then $own
				else map(select((.pull_requests | length) == 0 and .head_branch == $ref and .head_repository.full_name == $repo)) end)
			| .[] | select(.status == "completed" and .conclusion != "action_required") | .id'); then
		echo "::warning::#$number: could not list its Lint runs"
		failed=1
		continue
	fi
	if [ -z "$runs" ]; then
		echo "#$number: no finished Lint run for ${sha:0:10}, skipped"
		continue
	fi
	for run in $runs; do
		# Pull requests that share a head commit can match the same fork run.
		[[ "$reran" == *" $run "* ]] && continue
		reran+="$run "
		if gh api -X POST "repos/$GH_REPO/actions/runs/$run/rerun" --silent; then
			echo "#$number: re-ran Lint run $run"
		else
			echo "::warning::#$number: could not re-run Lint run $run; one older than 30 days or from before this check needs a push to the pull request"
			failed=1
		fi
	done
done <<<"$pulls"

exit "$failed"
