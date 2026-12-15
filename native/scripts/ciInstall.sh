#!/bin/sh
# The fallback install removes only Harper's platform package: with every optional dependency omitted Harper
# cannot start, since its storage engines' binaries are optional packages too.
#
#   sh native/scripts/ciInstall.sh harper.tgz
set -eu
harper=$(cd "$(dirname "$1")" && pwd)/$(basename "$1")
if command -v apk > /dev/null; then
	# gcompat: @harperfast/rocksdb-js's musl binary still needs the glibc loader.
	apk add --no-cache python3 make g++ linux-headers gcompat > /dev/null
fi
npm ci --ignore-scripts --no-audit --no-fund
npm run build:native
rm -rf native-pack
node native/scripts/pack.mts current native-pack
set -- "$PWD"/native-pack/*.tgz
platform=$1
work=$(mktemp -d)
for mode in uws node; do
	mkdir "$work/$mode"
	echo '{"private":true}' > "$work/$mode/package.json"
	if [ "$mode" = uws ]; then
		npm install --prefix "$work/$mode" --ignore-scripts --no-audit --no-fund "$harper" "$platform"
	else
		npm install --prefix "$work/$mode" --ignore-scripts --no-audit --no-fund "$harper"
		# npm installs it from the registry once this version is published.
		rm -rf "$work/$mode"/node_modules/@harperfast/harper-*-* "$work/$mode"/node_modules/harper/node_modules/@harperfast/harper-*-*
	fi
	node native/scripts/smokeHarper.mts "$work/$mode/node_modules/harper" "$mode"
done
rm -rf "$work"
