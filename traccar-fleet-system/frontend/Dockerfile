FROM node:20-alpine AS builder
WORKDIR /app

COPY package*.json ./
RUN npm ci --legacy-peer-deps

COPY . .
# CI passes BUILD_REF so BuildKit cannot reuse a stale `npm run build` layer for the same git SHA.
ARG BUILD_REF=local
# Baked into the SPA for production (override in CI with build-args if the public URL changes).
ARG VITE_API_BASE_URL=https://numz.site
ARG VITE_TRACCAR_PREFIX=/traccar
ARG VITE_FLEET_COMMAND_SHEET=1
ARG VITE_DISABLE_SERVICE_WORKER=false
ENV VITE_API_BASE_URL=$VITE_API_BASE_URL
ENV VITE_TRACCAR_PREFIX=$VITE_TRACCAR_PREFIX
ENV VITE_FLEET_COMMAND_SHEET=$VITE_FLEET_COMMAND_SHEET
ENV VITE_DISABLE_SERVICE_WORKER=$VITE_DISABLE_SERVICE_WORKER
RUN echo "build:${BUILD_REF}" && npm run build

FROM nginx:alpine
RUN apk add --no-cache wget
COPY nginx.conf /etc/nginx/conf.d/default.conf
COPY --from=builder /app/dist /usr/share/nginx/html
# Compress once at build time; nginx then serves the .gz copies (gzip_static).
RUN find /usr/share/nginx/html -type f \( -name '*.js' -o -name '*.css' -o -name '*.html' -o -name '*.svg' -o -name '*.json' \) -size +1k -exec gzip -9 -k {} +
EXPOSE 80
