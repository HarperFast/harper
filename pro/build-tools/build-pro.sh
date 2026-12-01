#!/usr/bin/env bash
# Builds the @harperfast/harper-pro release archive from this repository: one locked install, one build
# (core at dist/, pro at dist/pro/), Studio, then pro's manifest and the shipped files laid out by
# proPackage.mts, bundled and packed. The archive is written to the directory the build was started
# from (npm's INIT_CWD) when that is inside the checkout, else to the repository root.

set -e

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd -P)"
out="$(cd "${INIT_CWD:-$PWD}" && pwd -P)"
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

pack=""
partial=""
rebuildRe2=""

function cleanup {
  if [[ -n "$pack" ]]; then
    rm -rf "$pack"
  fi
  if [[ -n "$partial" ]]; then
    rm -f "$partial"
  fi
  if [[ -n "$rebuildRe2" ]]; then
    # re2's binary comes only from its install script; the checkout's WAF and tests need it.
    npm rebuild re2 || echo "npm rebuild re2 failed; run it before testing this checkout"
  fi
}

trap cleanup EXIT

if [[ "$IGNORE_PACKAGE_JSON_DIFF" != "true" ]]; then
  if use_git && ! git diff --quiet package.json pro/package.pro.json; then
    echo 'package.json or pro/package.pro.json has local changes; please restore or commit before running build'
    exit 1
  fi
fi

version=$(node -p 'require("./pro/package.pro.json").version')
packageFile="harperfast-harper-pro-${version}.tgz"
# A failed rebuild must not leave an earlier release archive available to publish.
rm -f harperfast-harper-pro-*.tgz "$out"/harperfast-harper-pro-*.tgz

echo -e "\n📦 Installing locked deps"
# npm ci would install from a leftover shrinkwrap instead of the lock the bundle is checked against.
rm -f npm-shrinkwrap.json
# No install script may run before the bundle is copied: it could rewrite bundled JavaScript.
rebuildRe2=1
npm ci --ignore-scripts

echo -e "\n📦 Building project"
# A stale dist/ would mask a file the compiler stopped emitting.
rm -rf dist
npm run pro:build

./build-tools/build-studio.sh

echo -e "\n📦 Preparing portable dependency bundle"
mkdir -p node_modules/.cache
pack=$(mktemp -d "$root/node_modules/.cache/harper-pro-package.XXXXXX")
node pro/build-tools/proPackage.mts assemble "$pack/source"
# The Docker images check their install against this lock.
cp "$pack/source/package-lock.json" node_modules/.cache/harper-pro-package-lock.json
node build-tools/bundleDependencies.ts prepare "$pack/source" "$pack/bundle"

echo -e "\n📦 Building package"
npm pack "$pack/bundle/package" --ignore-scripts --pack-destination "$pack"
mkdir "$pack/packed"
tar -xzf "$pack/$packageFile" --strip-components=1 -C "$pack/packed"
node build-tools/bundleDependencies.ts check "$pack/packed" "$pack/source/package-lock.json"
node -e '
	const { existsSync, readFileSync } = require("node:fs");
	const { join } = require("node:path");
	const root = process.argv[1];
	const manifest = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
	const assets = [
		...Object.values(manifest.bin),
		manifest.main,
		manifest.exports["."].default,
		manifest.exports["."].types,
		manifest.harper.entry,
		manifest.harper.defaultConfig,
		"static/defaultConfig.yaml",
		"dist/bin/harperdb.js",
		"studio/web/index.html",
	];
	const missing = assets.filter((asset) => !existsSync(join(root, asset)));
	if (!missing.length && !readFileSync(join(root, "static/defaultConfig.yaml")).equals(readFileSync(join(root, manifest.harper.defaultConfig)))) {
		throw new Error("Release archive has the wrong Pro configuration template at static/defaultConfig.yaml");
	}
	if (missing.length) throw new Error(`Release archive is missing ${missing.join(", ")}`);
' "$pack/packed"
# Copy beside the destination, then rename, so a partial archive never carries the release name.
partial="$out/.$packageFile.$$.partial"
cp "$pack/$packageFile" "$partial"
mv "$partial" "$out/$packageFile"
partial=""

echo -e "\n📦 Built Harper Pro ${version} in ${out}/${packageFile}"
echo "📦 Run 'npm publish ${packageFile}' to release"
