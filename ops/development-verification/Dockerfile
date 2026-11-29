# syntax=docker/dockerfile:1
FROM node:24.18.0-bookworm-slim AS dependencies
WORKDIR /build
RUN npm install -g pnpm@11.21.0
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
RUN pnpm fetch --frozen-lockfile --store-dir=/opt/rainver/store

FROM pgvector/pgvector:pg18
RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates chromium fonts-liberation fonts-noto-cjk \
    && rm -rf /var/lib/apt/lists/* \
    && groupadd --gid 1000 verification \
    && useradd --uid 1000 --gid 1000 --no-create-home verification
COPY --from=dependencies /usr/local/bin/node /usr/local/bin/node
COPY --from=dependencies /usr/local/lib/node_modules/pnpm /usr/local/lib/node_modules/pnpm
COPY --from=dependencies /opt/rainver/store /opt/rainver/store
COPY --from=dependencies /build/pnpm-lock.yaml /opt/rainver/pnpm-lock.yaml
RUN ln -s ../lib/node_modules/pnpm/bin/pnpm.mjs /usr/local/bin/pnpm
COPY ops/development-verification/entrypoint /usr/local/bin/rainver-development-verification
COPY ops/development-verification/browser.mjs /opt/rainver/browser.mjs
RUN chmod 755 /usr/local/bin/rainver-development-verification
ENV HOME=/tmp/verification-home XDG_CACHE_HOME=/tmp/verification-home/cache CI=true
USER 1000:1000
WORKDIR /work
ENTRYPOINT ["/usr/local/bin/rainver-development-verification"]
