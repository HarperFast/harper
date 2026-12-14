#!/usr/bin/env bash
# Re-runs the latest finished Lint Source Code run of each open pull request into $BRANCH that changes a design-doc
# file, so its budget check measures the pull request against the tip $BRANCH has now (see lint-code.yaml). A run still
# going is skipped: its design-doc check is the last step and reads the tip when it starts. Refreshes budget and
# ceiling changes; a reference a map change leaves stale in a code-only pull request is caught by Lint on $BRANCH.
# Needs GH_TOKEN, GH_REPO and BRANCH, the branch that moved. Exits 1 if any pull request could not be handled.
set -euo pipefail

pattern='(^|/)(DESIGN|MAP)\.md$|^build-tools/design-docs-ceilings\.json$'
failed=0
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
	# Pull requests can share a head commit. A run lists its pull request unless it came from a fork, which is then
	# matched by branch and repository.
	if ! run=$(gh api "repos/$GH_REPO/actions/workflows/lint-code.yaml/runs?event=pull_request&head_sha=$sha&per_page=20" |
		jq -r --argjson number "$number" --arg repo "$repo" --arg ref "$ref" '
			.workflow_runs
			| (map(select(any(.pull_requests[]?; .number == $number)))[0]
				// map(select((.pull_requests | length) == 0 and .head_branch == $ref and .head_repository.full_name == $repo))[0])
			| select(. != null and .status == "completed")
			| .id'); then
		echo "::warning::#$number: could not list its Lint runs"
		failed=1
		continue
	fi
	if [ -z "$run" ]; then
		echo "#$number: no finished Lint run for ${sha:0:10}, skipped"
	elif gh api -X POST "repos/$GH_REPO/actions/runs/$run/rerun" --silent; then
		echo "#$number: re-ran Lint run $run"
	else
		echo "::warning::#$number: could not re-run Lint run $run; one older than 30 days or from before this check needs a push to the pull request"
		failed=1
	fi
done <<<"$pulls"

exit "$failed"
