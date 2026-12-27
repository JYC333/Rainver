# rainver Web UI — multi-stage build
#
# Build context: repo root
# Run via docker-compose in ops/compose/ — the compose file selects a stage
# with `build.target`:
#   - dev         → target: dev   (Vite dev server, hot reload, source mounted)
#   - test / prod → target: prod  (static `dist` built by Vite, served by nginx)
#
# The default (last) stage is `prod`, so any build that forgets `target:` gets the
# production image rather than a dev server.

# ---- shared dependency layer ----------------------------------------------
FROM node:26.15.1-slim AS base

# pnpm retry config guards against transient ECONNRESET in WSL2/Docker builds.
ENV PNPM_HOME=/pnpm \
    PATH=/pnpm:$PATH \
    PNPM_CONFIG_STORE_DIR=/pnpm/cache/store \
    PNPM_CONFIG_CACHE_DIR=/pnpm/cache/metadata \
    PNPM_CONFIG_FETCH_RETRIES=5 \
    PNPM_CONFIG_FETCH_RETRY_MINTIMEOUT=20000 \
    PNPM_CONFIG_FETCH_RETRY_MAXTIMEOUT=120000

# Install the web package and its local protocol dependency from the workspace.
WORKDIR /repo
COPY package.json ./
# Node no longer ships Corepack; `packageManager` still names the one version.
RUN npm install -g "$(node -p "require('./package.json').packageManager.split('+')[0]")"

COPY pnpm-workspace.yaml pnpm-lock.yaml .npmrc ./
COPY packages/protocol/package.json ./packages/protocol/
COPY packages/reader-document/package.json ./packages/reader-document/
COPY server/package.json ./server/
COPY apps/web/package.json ./apps/web/
# The server, web and sandbox images share one cache by its id. It keeps the
# downloads and pnpm's record that this lockfile passed the supply-chain check,
# which otherwise asks the registry about every package in it on each install.
RUN --mount=type=cache,id=rainver-pnpm,target=/pnpm/cache \
    pnpm install --frozen-lockfile \
    --filter @rainver/protocol \
    --filter @rainver/reader-document \
    --filter @rainver/web

# Workspace library prebuild hooks resolve this shared helper from the repo root.
COPY tools/typescript/prepareIncremental.mjs ./tools/typescript/

WORKDIR /repo/packages/protocol
COPY packages/protocol/tsconfig.json packages/protocol/tsconfig.build.json ./
COPY packages/protocol/src ./src
RUN pnpm run build

WORKDIR /repo/packages/reader-document
COPY packages/reader-document/tsconfig.json packages/reader-document/tsconfig.build.json ./
COPY packages/reader-document/src ./src
RUN pnpm run build

WORKDIR /repo/apps/web

RUN mkdir -p node_modules/.cache/rainver \
    && sha256sum /repo/package.json /repo/pnpm-workspace.yaml /repo/pnpm-lock.yaml \
      /repo/packages/protocol/package.json /repo/packages/reader-document/package.json /repo/server/package.json package.json \
      | sha256sum \
      | awk '{print $1}' > node_modules/.cache/rainver/package-inputs.sha256

# ---- dev: Vite dev server -------------------------------------------------
# Source is bind-mounted by docker-compose, so we don't COPY it here. The PWA
# service worker is intentionally disabled in this stage (vite-plugin-pwa dev
# default), matching how the dev environment runs.
FROM base AS dev

COPY apps/web/docker/dev-entrypoint.sh /usr/local/bin/web-dev-entrypoint
RUN chmod +x /usr/local/bin/web-dev-entrypoint

EXPOSE 5173

# The Vite proxy defaults to http://server:8010 inside the compose network.
ENTRYPOINT ["web-dev-entrypoint"]
CMD ["node_modules/.bin/vite"]

# ---- build: produce the static production bundle --------------------------
FROM base AS build

COPY apps/web ./
COPY plugins /repo/plugins
RUN pnpm run build

# ---- prod: serve the built bundle via nginx -------------------------------
# This is what makes the PWA installable: real `dist/` output (manifest +
# service worker + precached assets) served over a static web server.
FROM nginx:1.31-alpine AS prod

COPY apps/web/nginx.conf /etc/nginx/conf.d/default.conf
# The one copy of the browser security headers, included by every location in
# default.conf. Deliberately *not* under conf.d/: the base image globs
# `conf.d/*.conf` into the http block, which would load this file a second time
# at http level as well as at each include site.
COPY apps/web/security-headers.conf /etc/nginx/security-headers.conf
COPY --from=build /repo/apps/web/dist /usr/share/nginx/html
# Runs before nginx starts; records this build's /assets/ in the mounted store
# and exposes the previous build's beside it (see the script and nginx.conf).
COPY apps/web/docker/retain-previous-assets.sh /docker-entrypoint.d/40-rainver-retain-previous-assets.sh
RUN chmod 0755 /docker-entrypoint.d/40-rainver-retain-previous-assets.sh

EXPOSE 80

# The base image's SIGQUIT lets in-flight requests finish. A release stream
# remains open by design, so put a bound on draining before Compose replaces us.
CMD ["nginx", "-g", "daemon off; worker_shutdown_timeout 3s;"]
