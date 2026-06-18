# syntax=docker/dockerfile:1
# -----------------------------------------------------------------------------
# crypto-orchestrator — multi-stage build.
#
# Build context is the REPO ROOT (this service depends on the @crypto-rails/events
# workspace package), so build with:
#   docker build -f services/crypto-orchestrator/Dockerfile -t crypto-orchestrator .
# -----------------------------------------------------------------------------

# ---- deps stage: install once against the workspace manifests for layer cache -
FROM node:22-slim AS deps
WORKDIR /repo
COPY package.json package-lock.json* tsconfig.base.json ./
COPY packages/events/package.json packages/events/
COPY services/crypto-orchestrator/package.json services/crypto-orchestrator/
RUN npm ci --workspaces --include-workspace-root || npm install

# ---- build stage: compile the shared package then the service ----------------
FROM deps AS build
WORKDIR /repo
COPY packages/events ./packages/events
COPY services/crypto-orchestrator ./services/crypto-orchestrator
RUN npm run build -w @crypto-rails/events \
 && npm run build -w @crypto-rails/crypto-orchestrator

# ---- runtime stage: lean, non-root -------------------------------------------
FROM node:22-slim AS runtime
ENV NODE_ENV=production
WORKDIR /repo
COPY --from=build /repo/node_modules ./node_modules
COPY --from=build /repo/packages/events/dist ./packages/events/dist
COPY --from=build /repo/packages/events/package.json ./packages/events/
COPY --from=build /repo/services/crypto-orchestrator/dist ./services/crypto-orchestrator/dist
COPY --from=build /repo/services/crypto-orchestrator/package.json ./services/crypto-orchestrator/

USER node
# No inbound port: the orchestrator is a Kafka consumer + gRPC/HTTP client, not a server.
ENTRYPOINT ["node", "services/crypto-orchestrator/dist/src/index.js"]
