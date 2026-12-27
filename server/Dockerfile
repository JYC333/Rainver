# rainver server — multi-stage build
#
# Build context: the REPO ROOT (not server), because the server and protocol are
# installed together from the repository pnpm workspace.
# Compose sets `context: ../../` and `dockerfile: server/Dockerfile`.
#
# This image serves the backend. The production image runs compiled JS
# (not tsx/ts-node).

# ---- server-base: system packages for dev and runtime --------------------------
FROM node:26.15.1-slim AS server-base
# Draws the text of covers whose PDF names a font without holding it, in Latin and Chinese; without one that text would
# be missing.
RUN apt-get update && apt-get install -y --no-install-recommends fonts-wqy-microhei && rm -rf /var/lib/apt/lists/*

# Match the PostgreSQL major used by the bundled Compose database.
ADD --chmod=644 --checksum=sha256:0144068502a1eddd2a0280ede10ef607d1ec592ce819940991203941564e8e76 https://www.postgresql.org/media/keys/ACCC4CF8.asc /etc/apt/keyrings/postgresql.asc
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates \
    && . /etc/os-release \
    && printf 'deb [signed-by=/etc/apt/keyrings/postgresql.asc] https://apt.postgresql.org/pub/repos/apt %s-pgdg main\n' "$VERSION_CODENAME" > /etc/apt/sources.list.d/pgdg.list \
    && apt-get update && apt-get install -y --no-install-recommends git postgresql-client-18 \
    && rm -f /etc/apt/sources.list.d/pgdg.list \
    && rm -rf /var/lib/apt/lists/*

# ---- pnpm-base: the pinned pnpm and the workspace manifests --------------------
# No compiler: the only packages with a native build are ssh2's optional speedups,
# which reach the workspace through testcontainers and fall back to JavaScript.
FROM server-base AS pnpm-base
WORKDIR /app

ENV PNPM_HOME=/pnpm \
    PATH=/pnpm:$PATH \
    PNPM_CONFIG_STORE_DIR=/pnpm/cache/store \
    PNPM_CONFIG_CACHE_DIR=/pnpm/cache/metadata \
    PNPM_CONFIG_FETCH_RETRIES=5 \
    PNPM_CONFIG_FETCH_RETRY_MINTIMEOUT=20000 \
    PNPM_CONFIG_FETCH_RETRY_MAXTIMEOUT=120000
COPY package.json ./
# Node no longer ships Corepack; `packageManager` still names the one version.
RUN npm install -g "$(node -p "require('./package.json').packageManager.split('+')[0]")"

COPY pnpm-workspace.yaml pnpm-lock.yaml .npmrc ./
COPY packages/protocol/package.json ./packages/protocol/
COPY packages/folder-read/package.json ./packages/folder-read/
COPY packages/outbound-guard/package.json ./packages/outbound-guard/
COPY packages/reader-document/package.json ./packages/reader-document/
COPY server/package.json ./server/
COPY apps/web/package.json ./apps/web/

# ---- deps: install workspace dependencies and build the workspace packages ----
# The server, web and sandbox images share one cache by its id. It keeps the
# downloads and pnpm's record that this lockfile passed the supply-chain check,
# which otherwise asks the registry about every package in it on each install.
FROM pnpm-base AS deps
RUN --mount=type=cache,id=rainver-pnpm,target=/pnpm/cache \
    pnpm install --frozen-lockfile \
    --filter @rainver/protocol \
    --filter @rainver/folder-read \
    --filter @rainver/outbound-guard \
    --filter @rainver/reader-document \
    --filter @rainver/server

# Workspace library prebuild hooks resolve this shared helper from the repo root.
COPY tools/typescript/prepareIncremental.mjs ./tools/typescript/

COPY packages/protocol/tsconfig.json packages/protocol/tsconfig.build.json ./packages/protocol/
COPY packages/protocol/src ./packages/protocol/src
RUN pnpm --filter @rainver/protocol build
COPY packages/folder-read/tsconfig.json packages/folder-read/tsconfig.build.json ./packages/folder-read/
COPY packages/folder-read/src ./packages/folder-read/src
RUN pnpm --filter @rainver/folder-read build
# The one outbound boundary: the block list and the pinned-address fetch the
# control plane's Source fetches go through.
COPY packages/outbound-guard/tsconfig.json packages/outbound-guard/tsconfig.build.json ./packages/outbound-guard/
COPY packages/outbound-guard/src ./packages/outbound-guard/src
RUN pnpm --filter @rainver/outbound-guard build
# The Reader document tree and the one Markdown converter the reading writer uses.
COPY packages/reader-document/tsconfig.json packages/reader-document/tsconfig.build.json ./packages/reader-document/
COPY packages/reader-document/src ./packages/reader-document/src
RUN pnpm --filter @rainver/reader-document build

# ---- build: compile TS -> dist ------------------------------------------------
FROM deps AS build
COPY server/tsconfig.json ./server/
COPY server/drizzle.config.ts ./server/
COPY server/src ./server/src
COPY server/migrations ./server/migrations
COPY server/scripts ./server/scripts
COPY plugins /app/plugins
RUN pnpm --filter @rainver/server schema:check
RUN pnpm --filter @rainver/server build

# ---- dev-runtime: full deps + writable dist for compose hot reload ------------
FROM deps AS dev-runtime
ENV NODE_ENV=development

COPY catalog /app/catalog
COPY server/tsconfig.json ./server/
COPY server/drizzle.config.ts ./server/
COPY server/scripts ./server/scripts
COPY server/src ./server/src
COPY server/migrations ./server/migrations
COPY plugins /app/plugins
COPY --from=build /app/server/dist /app/server/dist
WORKDIR /app/server

# CLI login helper processes need a writable HOME before their state is synced
# into the managed profile dir under RAINVER_HOME. Dev compose also
# runs TypeScript watch builds, so the compiled dist trees must be writable by
# the non-root runtime user.
RUN mkdir -p /home/node/.claude \
    && chown -R node:node /home/node /app/server/dist /app/packages/protocol/dist /app/packages/folder-read/dist /app/packages/outbound-guard/dist /app/packages/reader-document/dist
USER node
ENV HOME=/home/node

EXPOSE 8010

HEALTHCHECK --interval=30s --timeout=5s --retries=3 \
    CMD node -e "fetch('http://localhost:8010/health').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

CMD ["node", "dist/index.js"]

# ---- prod-deps: production node_modules ----------------------------------------
FROM pnpm-base AS prod-deps
RUN --mount=type=cache,id=rainver-pnpm,target=/pnpm/cache \
    pnpm install --prod --frozen-lockfile \
    --filter @rainver/protocol \
    --filter @rainver/folder-read \
    --filter @rainver/outbound-guard \
    --filter @rainver/reader-document \
    --filter @rainver/server

# ---- runtime: prod deps + compiled output -------------------------------------
FROM server-base AS runtime
WORKDIR /app
ENV NODE_ENV=production
# CI passes the publishing commit so /api/v1/status reports which build a
# pulled image is. A local build leaves it empty and the status stays null.
ARG RAINVER_BUILD_SHA=""
ENV APP_VERSION=${RAINVER_BUILD_SHA}

COPY packages/protocol/package.json ./packages/protocol/package.json
COPY --from=deps /app/packages/protocol/dist ./packages/protocol/dist
COPY packages/folder-read/package.json ./packages/folder-read/package.json
COPY --from=deps /app/packages/folder-read/dist ./packages/folder-read/dist
COPY packages/outbound-guard/package.json ./packages/outbound-guard/package.json
COPY --from=deps /app/packages/outbound-guard/dist ./packages/outbound-guard/dist
COPY packages/reader-document/package.json ./packages/reader-document/package.json
COPY --from=deps /app/packages/reader-document/dist ./packages/reader-document/dist
# Built-in catalog definitions served read-only by the catalog module
# (default SERVER_CATALOG_ROOT resolves to /app/catalog).
COPY catalog ./catalog
COPY server/package.json ./server/package.json
COPY --from=prod-deps /app/node_modules ./node_modules
COPY --from=prod-deps /app/packages/protocol/node_modules ./packages/protocol/node_modules
# pnpm keeps each workspace package's dependencies beside that package. The
# server's own undici installation cannot satisfy outbound-guard's import.
COPY --from=prod-deps /app/packages/outbound-guard/node_modules ./packages/outbound-guard/node_modules
# reader-document's markdown-it likewise sits beside that package.
COPY --from=prod-deps /app/packages/reader-document/node_modules ./packages/reader-document/node_modules
COPY --from=prod-deps /app/server/node_modules ./server/node_modules
WORKDIR /app/server

COPY server/migrations/*.sql ./migrations/
COPY --from=build /app/server/dist ./dist

# CLI login helper processes need a writable HOME before their state is synced
# into the managed profile dir under RAINVER_HOME.
RUN mkdir -p /home/node/.claude && chown -R node:node /home/node
USER node
ENV HOME=/home/node

# Check dependency resolution and plugin artifact access as the runtime user.
RUN pg_dump --version && flock --version \
    && node --input-type=module -e "await import('@rainver/outbound-guard'); await import('@rainver/reader-document'); await import('./dist/modules/plugins/builtInPlugins.js')" \
    && node -e "process.exit(require('@napi-rs/canvas').GlobalFonts.families.length ? 0 : 1)"

EXPOSE 8010

HEALTHCHECK --interval=30s --timeout=5s --retries=3 \
    CMD node -e "fetch('http://localhost:8010/health').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

CMD ["node", "dist/index.js"]
