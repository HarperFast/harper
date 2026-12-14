#!/usr/bin/env bash
# Re-runs the latest finished Lint Source Code run of each open pull request into $BRANCH that changes a design-doc
# file, so its design-doc check measures the pull request against the tip $BRANCH has now (see lint-code.yaml). A run
# still going is skipped: its design-doc check is the last step and reads the tip when it starts.
# Needs GH_TOKEN and GH_REPO, and BRANCH, the branch that moved. Exits 1 if any pull request could not be handled.
set -euo pipefail

pattern='(^|/)(DESIGN|MAP)\.md$|^build-tools/design-docs-ceilings\.json$'
failed=0

pulls=$(gh api --paginate "repos/$GH_REPO/pulls?state=open&base=$BRANCH&per_page=100" --jq '.[] | "\(.number) \(.head.sha)"')
while read -r number sha; do
	[ -n "$number" ] || continue
	if ! files=$(gh api --paginate "repos/$GH_REPO/pulls/$number/files?per_page=100" --jq '.[].filename'); then
		echo "::warning::#$number: could not list its files"
		failed=1
		continue
	fi
	grep -Eq "$pattern" <<<"$files" || continue
	# Several pull requests can share a head commit; a fork's run lists no pull request.
	if ! run=$(gh api "repos/$GH_REPO/actions/workflows/lint-code.yaml/runs?event=pull_request&head_sha=$sha&per_page=20" \
		--jq "[.workflow_runs[] | select((.pull_requests | length == 0) or any(.pull_requests[]; .number == $number))][0] | select(.status == \"completed\") | .id"); then
		echo "::warning::#$number: could not list its Lint runs"
		failed=1
		continue
	fi
	if [ -z "$run" ]; then
		echo "#$number: no finished Lint run for ${sha:0:10}, skipped"
	elif gh api -X POST "repos/$GH_REPO/actions/runs/$run/rerun" --silent; then
		echo "#$number: re-ran Lint run $run"
	else
		echo "::warning::#$number: could not re-run Lint run $run"
		failed=1
	fi
done <<<"$pulls"

exit "$failed"
