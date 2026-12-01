#!/usr/bin/env bash
# Builds the @harperfast/harper-pro release archive from the merged repository: one locked install at
# the root, then pro's build, Studio, dependency bundle and pack inside the staged harper-pro layout
# (pro/build-tools/stage.mts). The archive is written to the directory the build was started from
# (npm's INIT_CWD), as it was when this script ran in a harper-pro checkout.

set -e

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd -P)"
out="$(cd "${INIT_CWD:-$PWD}" && pwd -P)"
# Only ever write (and clear old archives) inside this checkout.
case "$out" in
  "$root" | "$root"/*) ;;
  *) out="$root" ;;
esac
cd "$root"

function use_git {
  # in some environments (e.g. Docker) we don't have the .git dir
  if [[ -n "$NO_USE_GIT" ]]; then
    return 1
  fi
  if command -v git >/dev/null 2>&1; then
    return 0
  fi
}

bundle=""
partial=""
rebuildRe2=""

function cleanup {
  if [[ -n "$bundle" ]]; then
    rm -rf "$bundle"
  fi
  if [[ -n "$partial" ]]; then
    rm -f "$partial"
  fi
  if [[ -n "$rebuildRe2" ]]; then
    # re2's binary comes only from its install script; the checkout's WAF and tests need it.
    (cd "$root" && npm rebuild re2) || echo "npm rebuild re2 failed; run it before testing this checkout"
  fi
}

trap cleanup EXIT

if [[ "$IGNORE_PACKAGE_JSON_DIFF" != "true" ]]; then
  if use_git && ! git diff --quiet package.json pro/package.json; then
    echo 'package.json or pro/package.json has local changes; please restore or commit before running build'
    exit 1
  fi
fi

version=$(node -p 'require("./pro/package.json").version')
packageFile="harperfast-harper-pro-${version}.tgz"
# A failed rebuild must not leave an earlier release archive available to publish.
rm -f harperfast-harper-pro-*.tgz "$out"/harperfast-harper-pro-*.tgz

echo -e "\n📦 Installing locked deps"
# npm ci would install from a leftover shrinkwrap instead of the lock the bundle is checked against.
rm -f npm-shrinkwrap.json
# No install script may run before the bundle is copied: it could rewrite bundled JavaScript.
rebuildRe2=1
npm ci --ignore-scripts

echo -e "\n📦 Staging the harper-pro layout"
node pro/build-tools/stage.mts
cd pro-stage

echo -e "\n📦 Building project"
# A stale dist/ would mask a file the compiler stopped emitting.
rm -rf dist
npm run build

./build-tools/build-studio.sh

echo -e "\n📦 Preparing portable dependency bundle"
mkdir -p node_modules/.cache
bundle=$(mktemp -d "$PWD/node_modules/.cache/harper-pro-package.XXXXXX")
node core/build-tools/bundleDependencies.ts prepare "$PWD" "$bundle/bundle"

echo -e "\n📦 Building package"
npm pack "$bundle/bundle/package" --ignore-scripts --pack-destination "$bundle"
mkdir "$bundle/packed"
tar -xzf "$bundle/$packageFile" --strip-components=1 -C "$bundle/packed"
node core/build-tools/bundleDependencies.ts check "$bundle/packed" "$PWD/package-lock.json"
node -e '
	const { existsSync, readFileSync } = require("node:fs");
	const { join } = require("node:path");
	const root = process.argv[1];
	const manifest = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
	const assets = [
		...Object.values(manifest.bin),
		manifest.main,
		manifest.exports["."],
		"index.d.ts",
		"static/defaultConfig.yaml",
		"studio/web/index.html",
	];
	const missing = assets.filter((asset) => !existsSync(join(root, asset)));
	if (missing.length) throw new Error(`Release archive is missing ${missing.join(", ")}`);
' "$bundle/packed"
# Copy beside the destination, then rename, so a partial archive never carries the release name.
partial="$out/.$packageFile.$$.partial"
cp "$bundle/$packageFile" "$partial"
mv "$partial" "$out/$packageFile"
partial=""

echo -e "\n📦 Built Harper Pro ${version} in ${out}/${packageFile}"
echo "📦 Run 'npm publish ${packageFile}' to release"
