# Customer portal (Next.js, standalone output). Build context is the repo root.
FROM node:22-slim AS build
WORKDIR /app
COPY apps/portal/package.json apps/portal/package-lock.json* ./
RUN npm ci || npm install
COPY apps/portal/ ./
RUN npm run build

FROM node:22-slim AS runtime
WORKDIR /app
ENV NODE_ENV=production
ENV PORT=3200
ENV HOSTNAME=0.0.0.0
COPY --from=build /app/.next/standalone ./
COPY --from=build /app/.next/static ./.next/static
COPY --from=build /app/public ./public
RUN mkdir -p .next/cache && chown -R node:node .next
EXPOSE 3200
USER node
CMD ["node", "server.js"]
