# syntax=docker/dockerfile:1
FROM node:24-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY tsconfig.json tsconfig.build.json ./
COPY src ./src
RUN npm run build

FROM node:24-slim AS runtime
ENV NODE_ENV=production
# The commit this image was built from; the server reports it as `<version>+<sha>` (src/version.ts).
# CI passes it; a local build without it reports the package version alone.
ARG BRAINSTEM_BUILD_SHA=""
ENV BRAINSTEM_BUILD_SHA=${BRAINSTEM_BUILD_SHA}
RUN apt-get update \
 && apt-get install -y --no-install-recommends ripgrep ca-certificates curl \
 && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force
COPY --from=build /app/dist ./dist
# /cache is where compose mounts the brainstem-cache volume (the index cache); a new volume
# takes this folder's mode. 1777 because the app runs as the host's uid (compose `user:`), which
# need not be 1000; the cache's own folder below it is created 0700 by the server.
RUN mkdir -p /vault /cache && chown -R node:node /vault /app && chmod 1777 /cache
# USER here just picks a default (node = uid/gid 1000); compose.yaml's
# `user: "${HOST_UID}:${HOST_GID}"` is what actually runs the container, so
# the bind-mounted vault is writable as the host user who owns it.
USER node
EXPOSE 3000
# start-period covers the boot-time wait for the quick tunnel's public-url file
# (up to 120 s in src/main.ts) — a shorter grace marks a normally-booting app unhealthy.
HEALTHCHECK --interval=10s --timeout=3s --start-period=130s --retries=5 \
  CMD curl -fsS http://localhost:3000/health || exit 1
CMD ["node", "dist/main.js"]
