# Builds a Node.js image identical to docker.io/node:<NODE_VERSION> except:
#  - the node binary is compiled with V8 pointer compression
#    (--experimental-enable-pointer-compression): ~40% lower JS heap memory,
#    4 GB heap cap per isolate (per worker thread — Node uses per-isolate cages)
#  - /usr/local/share/pprof-pointer-compression/ carries a @datadog/pprof addon
#    rebuilt against the pointer-compression V8 ABI (the upstream prebuilds
#    link the raw V8 ABI and segfault on a pointer-compression node); the main
#    Dockerfile swaps it into the installed package when present
#
# Node-API addons (rocksdb-js, lmdb, msgpackr/cbor-extract, argon2, @harperfast/uws,
# ...) are unaffected — Node-API is ABI-stable across this flag. Only raw-V8-ABI
# addons (pprof) need the rebuild.
#
# Published as harperfast/node-pointer-compression:<major> by the
# pro-publish-node-pc-image.yaml workflow (dispatch-only; re-run when NODE_VERSION
# or the pinned pprof version bumps), and consumed by pro/Dockerfile via the
# RUN_IMAGE build arg.

ARG NODE_VERSION=26

FROM docker.io/node:${NODE_VERSION} AS build

WORKDIR /usr/src

# Build the exact Node version shipped in the base image so the binary swap in
# the final stage is version-consistent (npm, headers, docs all match).
RUN <<-EOF
	set -e
	version="$(node -p 'process.version')"
	curl -fsSL "https://nodejs.org/dist/${version}/node-${version}.tar.xz" -o node.tar.xz
	mkdir node-src
	tar -xJf node.tar.xz -C node-src --strip-components=1
	rm node.tar.xz
EOF

WORKDIR /usr/src/node-src

# Default (per-isolate) cage: each worker thread gets its own 4 GB heap rather
# than all isolates sharing one cage.
RUN ./configure --experimental-enable-pointer-compression && make -j"$(nproc)"

RUN out/Release/node -e 'if (process.config.variables.v8_enable_pointer_compression !== 1) { throw new Error("pointer compression not enabled"); }'

# Rebuild @datadog/pprof against the pointer-compression ABI. Its npm package
# ships prebuilds only (no C++ sources, install script is `exit 0`), so build
# from the GitHub repo at the pinned version. Running node-gyp under the
# pointer-compression node is sufficient: node-gyp generates config.gypi from
# the running node's process.config, which carries v8_enable_pointer_compression
# and yields the matching V8 defines.
FROM docker.io/node:${NODE_VERSION} AS pprof

# Keep in sync with the @datadog/pprof version in package-lock.json.
ARG PPROF_VERSION=5.18.1

COPY --from=build /usr/src/node-src/out/Release/node /usr/local/bin/node

WORKDIR /usr/src
RUN <<-EOF
	set -e
	git clone --depth 1 -b "v${PPROF_VERSION}" https://github.com/DataDog/pprof-nodejs.git pprof
	cd pprof
	npm install --ignore-scripts --no-audit --no-fund
	npx node-gyp rebuild --jobs=max
EOF

FROM docker.io/node:${NODE_VERSION}

COPY --from=build /usr/src/node-src/out/Release/node /usr/local/bin/node
COPY --from=pprof /usr/src/pprof/build/Release/dd_pprof.node /usr/local/share/pprof-pointer-compression/dd_pprof.node

RUN node -e 'if (process.config.variables.v8_enable_pointer_compression !== 1) { throw new Error("pointer compression not enabled"); }'
