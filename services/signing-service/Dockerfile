# syntax=docker/dockerfile:1
# -----------------------------------------------------------------------------
# signing-service — multi-stage build.
#
# The custody boundary. Build context is the REPO ROOT (it depends on the
# @crypto-rails/events workspace package):
#   docker build -f services/signing-service/Dockerfile -t signing-service .
#
# In production this image is deployed to its OWN isolated network segment with
# its OWN deploy cadence and on-call (proto preamble): a compromise of the
# orchestration layer must not be able to reach in and mint signatures.
# -----------------------------------------------------------------------------

# ---- deps stage: install once against the workspace manifests for layer cache -
FROM node:22-slim AS deps
WORKDIR /repo
COPY package.json package-lock.json* tsconfig.base.json ./
COPY packages/events/package.json packages/events/
COPY services/signing-service/package.json services/signing-service/
RUN npm ci --workspaces --include-workspace-root || npm install

# ---- build stage: compile the shared package then the service ----------------
FROM deps AS build
WORKDIR /repo
COPY packages/events ./packages/events
COPY services/signing-service ./services/signing-service
RUN npm run build -w @crypto-rails/events \
 && npm run build -w @crypto-rails/signing-service

# ---- runtime stage: lean, non-root -------------------------------------------
FROM node:22-slim AS runtime
ENV NODE_ENV=production
WORKDIR /repo
COPY --from=build /repo/node_modules ./node_modules
COPY --from=build /repo/packages/events/dist ./packages/events/dist
COPY --from=build /repo/packages/events/package.json ./packages/events/
COPY --from=build /repo/services/signing-service/dist ./services/signing-service/dist
COPY --from=build /repo/services/signing-service/package.json ./services/signing-service/

USER node
EXPOSE 50052
ENTRYPOINT ["node", "services/signing-service/dist/src/index.js"]
