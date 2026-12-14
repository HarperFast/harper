#!/usr/bin/env bash
# Re-runs the latest finished Lint Source Code run of each open pull request into $BRANCH that changes a design-doc
# file, so its design-doc check measures the pull request against the tip $BRANCH has now (see lint-code.yaml). A
# pull request whose run is still going is skipped: that run fetches the tip itself when it reaches the check.
# Needs GH_TOKEN and GH_REPO, and BRANCH, the branch that moved.
set -euo pipefail

pattern='(^|/)(DESIGN|MAP)\.md$|^build-tools/design-docs-ceilings\.json$'

gh api --paginate "repos/$GH_REPO/pulls?state=open&base=$BRANCH&per_page=100" --jq '.[] | "\(.number) \(.head.sha)"' |
	while read -r number sha; do
		files=$(gh api --paginate "repos/$GH_REPO/pulls/$number/files?per_page=100" --jq '.[].filename')
		if ! grep -Eq "$pattern" <<<"$files"; then
			continue
		fi
		run=$(gh api "repos/$GH_REPO/actions/workflows/lint-code.yaml/runs?event=pull_request&head_sha=$sha&per_page=1" \
			--jq '.workflow_runs[0] | select(.status == "completed") | .id')
		if [ -z "$run" ]; then
			echo "#$number: no finished Lint run for ${sha:0:10}, skipped"
		elif gh api -X POST "repos/$GH_REPO/actions/runs/$run/rerun" --silent; then
			echo "#$number: re-ran Lint run $run"
		else
			echo "::warning::#$number: could not re-run Lint run $run"
		fi
	done
