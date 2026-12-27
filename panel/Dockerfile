# docker build -f panel/Dockerfile .
FROM node:24-alpine AS web
WORKDIR /web
COPY panel/web/ ./
RUN npm ci --no-audit --no-fund && npm run build
FROM node:24-alpine AS server
WORKDIR /app/panel/server
COPY plugin-sdk/ /app/plugin-sdk/
COPY panel/server/ ./
RUN npm ci --no-audit --no-fund && npm run build && npm prune --omit=dev --no-audit --no-fund
FROM node:24-alpine
WORKDIR /app/panel/server
COPY --from=server /app/plugin-sdk /app/plugin-sdk
COPY --from=server /app/panel/server/dist ./dist
COPY --from=server /app/panel/server/node_modules ./node_modules
COPY panel/server/package.json ./
COPY --from=web /web/dist /app/web
RUN mkdir -p /app/data/blobs && chown -R node:node /app/data
ENV HELIOSTAT_HOST=0.0.0.0 HELIOSTAT_WEB_DIR=/app/web HELIOSTAT_DATA_DIR=/app/data
USER node
EXPOSE 8787
CMD ["node", "dist/main.js"]
