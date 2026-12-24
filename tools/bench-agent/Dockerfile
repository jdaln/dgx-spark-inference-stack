# Licensed under AGPL-3.0-or-later with additional terms: see LICENSE and NOTICE.
#
# The sandbox for tools/bench-agent.mjs: OpenCode (hash-locked, install scripts off) and what a
# coding agent expects in a shell. It holds no key and no model; the tool passes both at run time.
FROM node:24-alpine@sha256:116b800c3754b440ee0aa3ed2f20f5bf3d99a554bfd9adeea09ea8017f6e85f5
RUN apk add --no-cache bash git jq ripgrep libstdc++ libgcc
WORKDIR /opt/opencode
COPY package.json package-lock.json ./
RUN npm ci --ignore-scripts --omit=dev --no-audit --no-fund
# The platform binary itself: the package's launcher wants its install script run.
ENV PATH=/opt/opencode/node_modules/opencode-linux-arm64-musl/bin:/usr/local/bin:/usr/bin:/bin
WORKDIR /work
