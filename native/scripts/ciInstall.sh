#!/bin/sh
# The fallback install removes only Harper's platform package: with every optional dependency omitted Harper
# cannot start, since its storage engines' binaries are optional packages too. On musl only the addon's load
# from the installed packages is checked: Harper itself does not start on Alpine (no CI runs it there).
#
#   sh native/scripts/ciInstall.sh harper.tgz
set -eu
harper=$(cd "$(dirname "$1")" && pwd)/$(basename "$1")
musl=
if command -v apk > /dev/null; then
	musl=1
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
	if [ -z "$musl" ]; then
		node native/scripts/smokeHarper.mts "$work/$mode/node_modules/harper" "$mode"
	elif [ "$mode" = uws ]; then
		(cd "$work/$mode/node_modules/harper" && node -e "require('./dist/native/lib/uws.js').App().close()")
	else
		if (cd "$work/$mode/node_modules/harper" && node -e "require('./dist/native/lib/uws.js')" 2> "$work/load.err"); then
			echo "the addon loaded without its platform package" >&2
			exit 1
		fi
		grep -q "harper-linux-[a-z0-9]*-musl is not installed" "$work/load.err"
	fi
done
rm -rf "$work"
