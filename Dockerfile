FROM node:24-alpine AS builder

ENV NEXT_TELEMETRY_DISABLED=1 \
    PATH=/app/node_modules/.bin:$PATH
ARG OPEN_MERCATO_DOCKER_REGISTRY_HOST=host.docker.internal

WORKDIR /app

RUN apk add --no-cache python3 make g++ ca-certificates openssl
RUN corepack enable && corepack prepare yarn@4.17.1 --activate

COPY package.json yarn.lock .yarnrc.yml ./
COPY packages/cpq/package.json ./packages/cpq/package.json
COPY packages/billing/package.json ./packages/billing/package.json
COPY packages/cpq-billing-connector/package.json ./packages/cpq-billing-connector/package.json
RUN if grep -Eq 'http://(localhost|127\\.0\\.0\\.1):' .yarnrc.yml; then \
      sed \
        -e "s#http://localhost:#http://${OPEN_MERCATO_DOCKER_REGISTRY_HOST}:#g" \
        -e "s#http://127.0.0.1:#http://${OPEN_MERCATO_DOCKER_REGISTRY_HOST}:#g" \
        .yarnrc.yml > .yarnrc.yml.container; \
      if ! grep -Eq '^checksumBehavior:' .yarnrc.yml.container; then \
        printf '\nchecksumBehavior: update\n' >> .yarnrc.yml.container; \
      fi; \
      mv .yarnrc.yml.container .yarnrc.yml; \
    fi
RUN yarn install --immutable

COPY . .
RUN yarn workspace @dainamite/cpq build
RUN yarn workspace @dainamite/billing build
RUN yarn workspace @dainamite/cpq-billing-connector build
RUN yarn generate
# Heap headroom lives in the `build` script (8192, as in the 0.9 template); a
# NODE_OPTIONS set here would be overridden by it.
# The Turbopack build cache (~1 GB) is useless at runtime; drop it in the same
# layer so it never reaches the runner stage.
RUN NODE_ENV=production yarn build && rm -rf .mercato/next/cache

FROM node:24-alpine AS dev

ENV NODE_ENV=development \
    NEXT_TELEMETRY_DISABLED=1 \
    PATH=/app/node_modules/.bin:$PATH
ARG OPEN_MERCATO_DOCKER_REGISTRY_HOST=host.docker.internal

WORKDIR /app

RUN apk add --no-cache python3 make g++ ca-certificates openssl
RUN corepack enable && corepack prepare yarn@4.17.1 --activate

COPY package.json yarn.lock .yarnrc.yml ./
COPY packages/cpq/package.json ./packages/cpq/package.json
COPY packages/billing/package.json ./packages/billing/package.json
COPY packages/cpq-billing-connector/package.json ./packages/cpq-billing-connector/package.json
RUN if grep -Eq 'http://(localhost|127\\.0\\.0\\.1):' .yarnrc.yml; then \
      sed \
        -e "s#http://localhost:#http://${OPEN_MERCATO_DOCKER_REGISTRY_HOST}:#g" \
        -e "s#http://127.0.0.1:#http://${OPEN_MERCATO_DOCKER_REGISTRY_HOST}:#g" \
        .yarnrc.yml > .yarnrc.yml.container; \
      if ! grep -Eq '^checksumBehavior:' .yarnrc.yml.container; then \
        printf '\nchecksumBehavior: update\n' >> .yarnrc.yml.container; \
      fi; \
      mv .yarnrc.yml.container .yarnrc.yml; \
    fi
RUN yarn install

COPY . .

COPY docker/scripts/dev-entrypoint.sh /app/docker/scripts/dev-entrypoint.sh
COPY docker/scripts/init-or-migrate.sh /app/docker/scripts/init-or-migrate.sh
RUN chmod +x /app/docker/scripts/dev-entrypoint.sh
RUN chmod +x /app/docker/scripts/init-or-migrate.sh

EXPOSE 3000
CMD ["/bin/sh", "/app/docker/scripts/dev-entrypoint.sh"]

FROM node:24-alpine AS runner

ARG CONTAINER_PORT=3000
ARG OPEN_MERCATO_DOCKER_REGISTRY_HOST=host.docker.internal

ENV NODE_ENV=production \
    NEXT_TELEMETRY_DISABLED=1 \
    COREPACK_HOME=/opt/corepack \
    PATH=/app/node_modules/.bin:$PATH \
    PORT=${CONTAINER_PORT}

WORKDIR /app

RUN apk add --no-cache ca-certificates openssl
# COREPACK_HOME is shared so the runtime user finds the yarn prepared here
# instead of downloading it on every container start.
RUN corepack enable && corepack prepare yarn@4.17.1 --activate \
 && chmod -R a+rX /opt/corepack

# Everything below is created by the runtime user. A trailing `chown -R /app`
# would copy all of node_modules into a second layer. `storage` must exist with
# the right owner: a new named volume mounted there inherits it.
RUN adduser -D -u 1001 omuser \
 && mkdir -p /app/storage \
 && chown -R omuser:omuser /app
USER omuser

COPY --chown=omuser:omuser package.json yarn.lock .yarnrc.yml ./
COPY --chown=omuser:omuser packages/cpq/package.json ./packages/cpq/package.json
COPY --chown=omuser:omuser packages/billing/package.json ./packages/billing/package.json
COPY --chown=omuser:omuser packages/cpq-billing-connector/package.json ./packages/cpq-billing-connector/package.json
RUN if grep -Eq 'http://(localhost|127\\.0\\.0\\.1):' .yarnrc.yml; then \
      sed \
        -e "s#http://localhost:#http://${OPEN_MERCATO_DOCKER_REGISTRY_HOST}:#g" \
        -e "s#http://127.0.0.1:#http://${OPEN_MERCATO_DOCKER_REGISTRY_HOST}:#g" \
        .yarnrc.yml > .yarnrc.yml.container; \
      if ! grep -Eq '^checksumBehavior:' .yarnrc.yml.container; then \
        printf '\nchecksumBehavior: update\n' >> .yarnrc.yml.container; \
      fi; \
      mv .yarnrc.yml.container .yarnrc.yml; \
    fi
RUN yarn workspaces focus --all --production && rm -rf ~/.yarn/berry

COPY --chown=omuser:omuser --from=builder /app/public ./public
COPY --chown=omuser:omuser --from=builder /app/src ./src
COPY --chown=omuser:omuser --from=builder /app/types ./types
COPY --chown=omuser:omuser --from=builder /app/.mercato ./.mercato
# Turbopack links each external package by its node_modules path in the builder
# (.mercato/next/node_modules/<name>-<hash>). This stage installs production
# packages only, so yarn can hoist the same package elsewhere and leave the link
# dangling: the server then fails with "Failed to load external module". Fail the
# build instead. Fix: make the package a direct dependency in package.json (why
# `postcss` and `prettier` are there), so both installs put it at the root.
RUN broken="$(find .mercato/next/node_modules -type l ! -exec test -e {} \; -print)"; \
    if [ -n "$broken" ]; then \
      echo "Dangling Turbopack externals (hoisted differently in this stage):"; \
      for link in $broken; do echo "  $link -> $(readlink "$link")"; done; \
      exit 1; \
    fi
COPY --chown=omuser:omuser --from=builder /app/next.config.ts ./next.config.ts
COPY --chown=omuser:omuser --from=builder /app/postcss.config.mjs ./postcss.config.mjs
COPY --chown=omuser:omuser --from=builder /app/components.json ./components.json
COPY --chown=omuser:omuser --from=builder /app/tsconfig.json ./tsconfig.json
# Ship src alongside dist, mirroring the published npm layout (`files: [dist, src]`).
# The package export maps resolve `./*.json` to `./src/*.json`, and `mercato server start`
# bundles .mercato/generated/modules.cli.generated.ts at startup, which imports
# @dainamite/billing/modules/billing/i18n/*.json — without src the container crashes.
COPY --chown=omuser:omuser --from=builder /app/packages/cpq/dist ./packages/cpq/dist
COPY --chown=omuser:omuser --from=builder /app/packages/cpq/src ./packages/cpq/src
COPY --chown=omuser:omuser --from=builder /app/packages/billing/dist ./packages/billing/dist
COPY --chown=omuser:omuser --from=builder /app/packages/billing/src ./packages/billing/src
COPY --chown=omuser:omuser --from=builder /app/packages/cpq-billing-connector/dist ./packages/cpq-billing-connector/dist
COPY --chown=omuser:omuser --from=builder /app/packages/cpq-billing-connector/src ./packages/cpq-billing-connector/src
COPY --chown=omuser:omuser docker/scripts/init-or-migrate.sh /app/docker/scripts/init-or-migrate.sh
RUN chmod +x /app/docker/scripts/init-or-migrate.sh

EXPOSE ${CONTAINER_PORT}
# Public, DB-free route. The start period covers migrations, the role ACL sync
# and the Next.js boot; failures inside it do not count.
HEALTHCHECK --interval=15s --timeout=5s --start-period=180s --retries=5 \
  CMD wget -q -O /dev/null "http://127.0.0.1:${PORT}/api/version" || exit 1
# Migrate (fatal), then grant existing tenants' roles the features of any newly
# enabled module (idempotent, non-fatal — same as the 0.9 template's
# init-or-migrate.sh), then start. Without the sync, modules added after a
# tenant was seeded answer 403 for its existing users. Runs before `yarn start`
# because RBAC caches ACLs in-process.
CMD ["sh", "-c", "yarn db:migrate && { yarn mercato auth sync-role-acls || echo 'WARNING: role ACL sync failed; newly enabled modules may be inaccessible until it is run manually.'; } && exec yarn start"]
