# syntax=docker/dockerfile:1
# Lantern Books: Svelte PWA + Node relay/API in one small image.

FROM node:26-alpine AS build
WORKDIR /src
COPY package.json package-lock.json ./
COPY app/package.json app/
COPY server/package.json server/
RUN npm ci --no-audit --no-fund
COPY app app
COPY server server
RUN npm run build && npm --workspace server run typecheck

FROM node:26-alpine
# ffmpeg stitches and encodes the AI-read chapters (server/src/tts)
RUN apk add --no-cache ffmpeg
ENV NODE_ENV=production \
    PORT=8080 \
    DATA_DIR=/data \
    STATIC_DIR=/app/app/dist
WORKDIR /app
COPY package.json package-lock.json ./
COPY app/package.json app/
COPY server/package.json server/
RUN npm ci --omit=dev --workspace server --no-audit --no-fund && npm cache clean --force
COPY server/src server/src
COPY --from=build /src/app/dist app/dist
RUN mkdir -p /data && chown node:node /data
USER node
VOLUME /data
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s CMD wget -qO- http://127.0.0.1:8080/healthz || exit 1
CMD ["node", "--disable-warning=ExperimentalWarning", "server/src/index.ts"]
