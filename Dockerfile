# syntax=docker/dockerfile:1

# Stage 1: build minified assets (esbuild is a devDependency; sources in
# public/ stay readable in git, only dist/public ships to the runtime).
FROM node:22-bookworm-slim AS assets
WORKDIR /app
COPY package.json package-lock.json ./
COPY public ./public
COPY scripts/build-assets.mjs scripts/critical-css.mjs ./scripts/
RUN npm ci && node scripts/build-assets.mjs

FROM node:22-bookworm-slim

ENV NODE_ENV=production \
    DATA_DIR=/data \
    HOST=0.0.0.0 \
    PORT=8080

# ffprobe (from ffmpeg) verifies stream codecs for direct providers before a stream is listed.
RUN apt-get update \
    && apt-get install -y --no-install-recommends ffmpeg ca-certificates \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force

COPY server ./server
COPY --from=assets /app/dist ./dist
COPY scripts ./scripts

RUN mkdir -p /data && chown -R node:node /data
USER node

VOLUME ["/data"]
EXPOSE 8080

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:' + (process.env.PORT || 8080) + '/api/health').then((r) => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

CMD ["node", "--no-warnings", "server/index.js"]
