# Debian trixie (glibc 2.41) is required at runtime: uWebSockets.js v20.68.0's
# prebuilt Linux binaries link against GLIBC_2.38, which bookworm (glibc 2.36)
# does not provide — the addon fails to load on bookworm even though it ships in
# the image. glibc is forward-compatible, so every other native dep (built
# against <=2.36) keeps loading on trixie. Build and run stages are kept in lock-
# step so from-source addons compiled in the build stage match the run glibc.
ARG NODE_BUILD_VERSION=26-trixie
ARG NODE_VERSION=26-trixie
# Runtime base image. Override with harperfast/node-pointer-compression:<ver>
# to produce the pointer-compression image variant (harper#919): the standard
# node image with the node binary rebuilt with V8 pointer compression (plus a
# matching uWebSockets.js addon, swapped in below).
ARG RUN_IMAGE=docker.io/node:${NODE_VERSION}

FROM docker.io/node:${NODE_BUILD_VERSION} AS build

WORKDIR /usr/src/harper-pro

COPY . .

RUN env NO_USE_GIT=true npm run pro:package

FROM ${RUN_IMAGE} AS run

# Change node user to harper
RUN <<-EOF
  set -e
  mkdir -p /home/harperdb
  usermod -d /home/harperdb -l harperdb node
  groupmod -n harperdb node
  rm -rf /home/node
  chown -R harperdb:harperdb /home/harperdb
  apt-get update
  apt-get install -y --no-install-recommends libjemalloc2 zstd
  rm -rf /var/lib/apt/lists/*
EOF

WORKDIR /home/harperdb

USER harperdb

# Install pnpm
RUN <<EOF
  set -e
  wget -qO /tmp/install-pnpm.sh https://get.pnpm.io/install.sh
  ENV="$HOME/.bashrc" SHELL="$(which bash)" bash /tmp/install-pnpm.sh
  rm /tmp/install-pnpm.sh
EOF

COPY --from=build /usr/src/harper-pro/harperfast-harper-pro-*.tgz .

# Configure NPM
ENV NPM_CONFIG_PREFIX=/home/harperdb/.npm-global
ENV PATH=/home/harperdb/.npm-global/bin:$PATH

# Install Harper Pro globally. Without `set -e` a failed install is masked by the
# exit status of the cleanup commands that follow it, and `harper version` asserts
# the installed bin actually resolves and runs: v5.2.0-beta.4 published an image
# with no harper in it off a green build when npm install hit a transient ETARGET.
# re2 (the WAF's regex engine) gets its binary only from its install script,
# which npm 12 skips unless allowed; npm 10/11 run it regardless.
RUN <<-EOF
  set -e
  npm install --global --allow-scripts=re2 harperfast-harper-pro-*.tgz
  harper version
  rm harperfast-harper-pro-*.tgz
  mkdir -p /home/harperdb/harper
  chown harperdb:harperdb /home/harperdb/harper
EOF
RUN --mount=type=bind,from=build,source=/usr/src/harper-pro,target=/tmp/harper-pro-source \
  node /tmp/harper-pro-source/build-tools/bundleDependencies.ts installed \
    "$NPM_CONFIG_PREFIX/lib/node_modules/@harperfast/harper-pro" /tmp/harper-pro-source/node_modules/.cache/harper-pro-package-lock.json

# uWS is opt-in for npm consumers but remains bundled in official images.
COPY --from=build --chown=harperdb:harperdb /usr/src/harper-pro/node_modules/uWebSockets.js /home/harperdb/.npm-global/lib/node_modules/@harperfast/harper-pro/node_modules/uWebSockets.js/

# On a pointer-compression base (RUN_IMAGE=harperfast/node-pointer-compression),
# make the native-module tree safe for the pointer-compression V8 ABI — raw-V8-ABI
# prebuilds (uWS, @datadog/pprof) load cleanly but segfault on first use there:
#  - swap in the uWS and pprof binaries rebuilt for that ABI (carried by the
#    base image); the marker files tell the runtime guards they are safe to load
#  - drop version-specific direct-V8 addon variants (node.abi*.node) so their
#    Node-API builds load instead
#  - fail the build if any raw-V8-ABI binary that could load here remains
# No-op on the standard base (the artifacts directory doesn't exist there).
COPY --from=build /usr/src/harper-pro/pro/build-tools/check-native-abi-pointer-compression.js /usr/local/share/
RUN <<-EOF
  set -e
  uws_pc=/usr/local/share/uws-pointer-compression
  if [ -d "$uws_pc" ]; then
    modules=$NPM_CONFIG_PREFIX/lib/node_modules/@harperfast/harper-pro/node_modules
    test -d "$modules/uWebSockets.js"
    cp "$uws_pc"/*.node "$modules/uWebSockets.js/"
    touch "$modules/uWebSockets.js/.pointer-compression-build"

    pprof_dir="$modules/@datadog/pprof"
    test -d "$pprof_dir"
    rm -rf "$pprof_dir/prebuilds"
    mkdir -p "$pprof_dir/prebuilds/linux-$(node -p 'process.arch')"
    cp /usr/local/share/pprof-pointer-compression/dd_pprof.node \
      "$pprof_dir/prebuilds/linux-$(node -p 'process.arch')/dd_pprof.node.abi$(node -p 'process.versions.modules').node"
    touch "$pprof_dir/.pointer-compression-build"

    find "$modules" -name 'node.abi*.node' -delete

    node /usr/local/share/check-native-abi-pointer-compression.js "$NPM_CONFIG_PREFIX/lib/node_modules/@harperfast/harper-pro"
  fi
EOF

# Set after the install steps so the build runs on glibc; see build-tools/DESIGN.md.
# A preload the loader cannot resolve only warns and falls back to glibc, so check
# that node's malloc binds to jemalloc, then that node and harper run under it.
ENV LD_PRELOAD=libjemalloc.so.2
RUN <<-EOF
  set -e
  LD_DEBUG=bindings LD_DEBUG_OUTPUT=/tmp/ld node -e 0
  grep -q 'binding file node .*/libjemalloc\.so\.2 .*normal symbol .malloc. ' /tmp/ld.*
  rm /tmp/ld.*
  harper version
EOF

VOLUME /home/harperdb/harper

# Harper config parameters
ENV HDB_ADMIN_USERNAME=admin
ENV HDB_ADMIN_PASSWORD=password
ENV ROOTPATH=/home/harperdb/harper
ENV TC_AGREEMENT=yes
ENV OPERATIONSAPI_NETWORK_PORT=9925
ENV LOGGING_STDSTREAMS=true
ENV NODE_HOSTNAME=localhost
ENV DEFAULTS_MODE=prod

EXPOSE 9925
EXPOSE 9926
EXPOSE 9932
EXPOSE 9933

ENTRYPOINT ["harper"]

CMD ["run"]
