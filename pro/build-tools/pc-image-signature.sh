#!/usr/bin/env bash
# Deterministic content signature over the pointer-compression base image's build
# inputs. pro-publish-node-pc-image.yaml records a `sig-<hash>` tag from it; the daily
# pro-check-node-pc-image-drift.yaml job recomputes it from the repo pins and probes for
# that tag. Both call THIS script so their hashes agree byte-for-byte — do not
# reimplement the formula in either workflow.
#
# Usage: pc-image-signature.sh <node-exact> <pprof-version>
#   node-exact          e.g. 24.18.0 (no leading v)
#   pprof-version       @datadog/pprof version from package-lock.json
set -euo pipefail

if [ "$#" -ne 2 ]; then
	echo "usage: $0 <node-exact> <pprof-version>" >&2
	exit 2
fi

# sha256sum on Linux (the CI runners); fall back to shasum so the script also runs
# locally on macOS. Both print "<hash>  <file>", so cut -c1-16 takes the hash prefix.
sha256() {
	if command -v sha256sum >/dev/null 2>&1; then
		sha256sum
	elif command -v shasum >/dev/null 2>&1; then
		shasum -a 256
	else
		echo "error: neither sha256sum nor shasum found" >&2
		exit 1
	fi
}

printf 'node=%s;pprof=%s' "$1" "$2" | sha256 | cut -c1-16
