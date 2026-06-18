# syntax=docker/dockerfile:1
# -----------------------------------------------------------------------------
# node-gateway — multi-stage build. Build context is the repo root:
#   docker build -f services/node-gateway/Dockerfile -t node-gateway .
#
# node-gateway has ZERO runtime dependencies (it uses only Node 22 built-ins:
# node:http, fetch, AbortSignal), so the runtime image carries just the compiled
# JS — no node_modules at all.
# -----------------------------------------------------------------------------

# ---- build stage -------------------------------------------------------------
FROM node:22-slim AS build
WORKDIR /repo
COPY package.json package-lock.json* tsconfig.base.json ./
COPY services/node-gateway/package.json services/node-gateway/
RUN npm ci --workspaces --include-workspace-root || npm install
COPY services/node-gateway ./services/node-gateway
RUN npm run build -w @crypto-rails/node-gateway

# ---- runtime stage -----------------------------------------------------------
FROM node:22-slim AS runtime
ENV NODE_ENV=production
WORKDIR /repo
COPY --from=build /repo/services/node-gateway/dist ./services/node-gateway/dist
COPY --from=build /repo/services/node-gateway/package.json ./services/node-gateway/

EXPOSE 8081
USER node
ENTRYPOINT ["node", "services/node-gateway/dist/src/index.js"]
