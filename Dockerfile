# ---- build -------------------------------------------------------------------------------
FROM node:22-bookworm-slim AS build
RUN apt-get update \
  && apt-get install -y --no-install-recommends python3 make g++ \
  && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY package.json package-lock.json ./
COPY packages/agent/package.json packages/agent/
COPY apps/manager/package.json apps/manager/
RUN npm ci
COPY . .
RUN npm run build && npm prune --omit=dev

# ---- runtime -----------------------------------------------------------------------------
FROM node:22-bookworm-slim
# git for cloning/pushing; make + corepack so the checks of target repos (npm/pnpm/yarn/make) run.
RUN apt-get update \
  && apt-get install -y --no-install-recommends git ca-certificates make \
  && rm -rf /var/lib/apt/lists/* \
  && corepack enable
ENV NODE_ENV=production DATA_DIR=/data PORT=8080
WORKDIR /app
COPY --from=build /app /app
COPY docker-entrypoint.sh /usr/local/bin/docker-entrypoint.sh
EXPOSE 8080
ENTRYPOINT ["docker-entrypoint.sh"]
CMD ["node", "apps/manager/dist-server/index.js"]
