#!/bin/sh
# Installs a packed harper as a consumer does, beside this machine's platform package built from the checkout,
# and checks that Harper serves HTTP through uWS from it; then installs harper without its platform package, as
# on a platform the release has none for, and checks that it serves with Node's server and one warning. (It
# cannot start with every optional dependency omitted: its storage engines' binaries are optional packages
# too.) Run from the checkout root.
#
#   sh native/scripts/ciInstall.sh harper.tgz
set -eu
harper=$(cd "$(dirname "$1")" && pwd)/$(basename "$1")
if command -v apk > /dev/null; then
	apk add --no-cache python3 make g++ linux-headers > /dev/null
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
