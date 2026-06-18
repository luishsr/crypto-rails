# Multi-stage build for the wallet service.
FROM node:22-alpine AS build
WORKDIR /app
COPY package.json package-lock.json* ./
COPY tsconfig.base.json ./
COPY packages ./packages
COPY services/wallet ./services/wallet
RUN npm ci --workspaces --include-workspace-root || npm install
RUN npm run build -w @crypto-rails/events && npm run build -w @crypto-rails/wallet

FROM node:22-alpine AS runtime
WORKDIR /app
ENV NODE_ENV=production
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/packages ./packages
COPY --from=build /app/services/wallet/dist ./services/wallet/dist
COPY --from=build /app/services/wallet/package.json ./services/wallet/
EXPOSE 50054
USER node
CMD ["node", "services/wallet/dist/index.js"]
