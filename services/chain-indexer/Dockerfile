# syntax=docker/dockerfile:1
# -----------------------------------------------------------------------------
# chain-indexer — multi-stage build.
#
# Build context is the REPO ROOT (this service depends on the @crypto-rails/events
# workspace package), so build with:
#   docker build -f services/chain-indexer/Dockerfile -t chain-indexer .
# -----------------------------------------------------------------------------

# ---- deps stage: install once against the workspace manifests for layer cache -
FROM node:22-slim AS deps
WORKDIR /repo
# Copy only manifests first so `npm ci` is cached unless a dependency changes.
COPY package.json package-lock.json* tsconfig.base.json ./
COPY packages/events/package.json packages/events/
COPY services/chain-indexer/package.json services/chain-indexer/
RUN npm ci --workspaces --include-workspace-root || npm install

# ---- build stage: compile the shared package then the service ----------------
FROM deps AS build
WORKDIR /repo
COPY packages/events ./packages/events
COPY services/chain-indexer ./services/chain-indexer
RUN npm run build -w @crypto-rails/events \
 && npm run build -w @crypto-rails/chain-indexer

# ---- runtime stage: lean, non-root -------------------------------------------
FROM node:22-slim AS runtime
ENV NODE_ENV=production
WORKDIR /repo
# node_modules (incl. the linked workspace packages) and compiled output only.
COPY --from=build /repo/node_modules ./node_modules
COPY --from=build /repo/packages/events/dist ./packages/events/dist
COPY --from=build /repo/packages/events/package.json ./packages/events/
COPY --from=build /repo/services/chain-indexer/dist ./services/chain-indexer/dist
COPY --from=build /repo/services/chain-indexer/package.json ./services/chain-indexer/

USER node
# No inbound port: the indexer is a Kafka producer + RPC client, not a server.
ENTRYPOINT ["node", "services/chain-indexer/dist/src/index.js"]
