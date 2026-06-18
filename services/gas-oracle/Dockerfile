# syntax=docker/dockerfile:1
# -----------------------------------------------------------------------------
# gas-oracle — multi-stage build. Build context is the REPO ROOT (npm workspaces):
#   docker build -f services/gas-oracle/Dockerfile -t gas-oracle .
# -----------------------------------------------------------------------------

# ---- deps stage: install once against the workspace manifests for layer cache -
FROM node:22-slim AS deps
WORKDIR /repo
COPY package.json package-lock.json* tsconfig.base.json ./
COPY services/gas-oracle/package.json services/gas-oracle/
RUN npm ci --workspaces --include-workspace-root || npm install

# ---- build stage -------------------------------------------------------------
FROM deps AS build
WORKDIR /repo
COPY services/gas-oracle ./services/gas-oracle
RUN npm run build -w @crypto-rails/gas-oracle

# ---- runtime stage: lean, non-root -------------------------------------------
FROM node:22-slim AS runtime
ENV NODE_ENV=production
WORKDIR /repo
COPY --from=build /repo/node_modules ./node_modules
COPY --from=build /repo/services/gas-oracle/dist ./services/gas-oracle/dist
COPY --from=build /repo/services/gas-oracle/package.json ./services/gas-oracle/

USER node
EXPOSE 8082
ENTRYPOINT ["node", "services/gas-oracle/dist/src/index.js"]
