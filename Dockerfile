# syntax=docker/dockerfile:1
# LightGit production images.
#
#   api     API, Git over HTTP, SSH, LFS, webhooks, Actions scheduling
#   web     Next.js frontend (served through the API's reverse proxy)
#   runner  Actions runner (shell and docker executors)
#
# docker compose builds each target. A single image can be built with
#   docker build --target api -t lightgit/api .

# ---------------------------------------------------------------- base ------
FROM node:22-alpine AS base
# git: every repository operation; openssh-client: mirrors over ssh://;
# tini: PID 1 that forwards signals so git children are reaped.
RUN apk add --no-cache git openssh-client tini tzdata ca-certificates su-exec \
 && corepack enable \
 && git config --system --add safe.directory '*'
WORKDIR /app
ENV NEXT_TELEMETRY_DISABLED=1 \
    PNPM_HOME=/pnpm \
    PATH=/pnpm:$PATH \
    CI=true

# ------------------------------------------------------------- deps ---------
FROM base AS deps
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml turbo.json tsconfig.base.json ./
COPY packages/shared/package.json packages/shared/
COPY packages/config/package.json packages/config/
COPY packages/db/package.json packages/db/
COPY packages/git-core/package.json packages/git-core/
COPY packages/markdown/package.json packages/markdown/
COPY apps/api/package.json apps/api/
COPY apps/runner/package.json apps/runner/
COPY apps/web/package.json apps/web/
RUN pnpm install --frozen-lockfile

# ------------------------------------------------------------- build --------
FROM deps AS build
COPY . .
# Prisma clients for all three dialects (the server picks one at runtime)
RUN pnpm --filter @lightgit/db generate
# Next.js standalone output
RUN pnpm --filter @lightgit/web build
# Drop dev dependencies so the image only carries what runs
RUN pnpm install --frozen-lockfile --prod

# ------------------------------------------------------------- api ----------
FROM base AS api
ENV NODE_ENV=production \
    LIGHTGIT_CONFIG=/data/config.toml \
    LIGHTGIT__STORAGE__DATA_DIR=/data \
    LIGHTGIT__SERVER__HOST=0.0.0.0 \
    LIGHTGIT__SERVER__PORT=3000 \
    LIGHTGIT__SERVER__WEB_UPSTREAM=http://web:3001 \
    LIGHTGIT__SSH__HOST=0.0.0.0 \
    LIGHTGIT__SSH__PORT=2222 \
    LIGHTGIT__SSH__PUBLIC_PORT=2222
COPY --from=build /app /app
RUN mkdir -p /data && chown -R node:node /data /app
USER node
EXPOSE 3000 2222
VOLUME ["/data"]
HEALTHCHECK --interval=30s --timeout=5s --start-period=40s --retries=5 \
  CMD node -e "fetch('http://127.0.0.1:3000/api/v1/healthz').then((r)=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
ENTRYPOINT ["/sbin/tini", "--"]
WORKDIR /app/apps/api
CMD ["node", "--import", "tsx", "src/main.ts"]

# ------------------------------------------------------------- web ----------
FROM base AS web
ENV NODE_ENV=production \
    PORT=3001 \
    HOSTNAME=0.0.0.0 \
    APP_DIR=/app/apps/web \
    LIGHTGIT_API_INTERNAL_URL=http://api:3000
COPY --from=build /app/apps/web/.next/standalone /app/apps/web/.next/standalone
COPY --from=build /app/apps/web/.next/static /app/apps/web/.next/static
COPY --from=build /app/apps/web/public /app/apps/web/public
COPY docker/web-entrypoint.sh /usr/local/bin/web-entrypoint
RUN chmod +x /usr/local/bin/web-entrypoint && chown -R node:node /app
USER node
EXPOSE 3001
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=5 \
  CMD node -e "fetch('http://127.0.0.1:3001/favicon.svg').then((r)=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
ENTRYPOINT ["/sbin/tini", "--", "/usr/local/bin/web-entrypoint"]
CMD ["node", "/app/apps/web/.next/standalone/apps/web/server.js"]

# ---------------------------------------------------------- runner ----------
FROM base AS runner
ENV NODE_ENV=production
# The docker executor drives the host daemon through the mounted socket
RUN apk add --no-cache docker-cli
COPY --from=build /app /app
COPY docker/runner-entrypoint.sh /usr/local/bin/runner-entrypoint
RUN chmod +x /usr/local/bin/runner-entrypoint \
 && mkdir -p /runner-work && chown -R node:node /app /runner-work
USER node
WORKDIR /app/apps/runner
ENV LIGHTGIT_RUNNER_CONFIG=/runner-work/.lightgit-runner.json \
    LIGHTGIT_RUNNER_WORKDIR=/runner-work
VOLUME ["/runner-work"]
ENTRYPOINT ["/sbin/tini", "--", "/usr/local/bin/runner-entrypoint"]
