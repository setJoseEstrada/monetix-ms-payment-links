# syntax=docker/dockerfile:1
# ---------- build ----------
FROM node:22-alpine AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY tsconfig.json tsconfig.build.json ./
COPY src ./src
COPY migrations ./migrations
RUN npm run build && npm prune --omit=dev

# ---------- runtime ----------
FROM node:22-alpine AS runtime
ENV NODE_ENV=production PORT=3000 HOST=0.0.0.0
WORKDIR /app
# tini: PID 1 que reenvía SIGTERM, para que NestJS cierre conexiones al hacer rollout.
# Parches del sistema base + tini. npm/npx/yarn no se usan en runtime (el entrypoint llama a node):
# se eliminan para reducir superficie de ataque (Trivy reportaba sus dependencias internas).
RUN apk upgrade --no-cache && apk add --no-cache tini \
 && rm -rf /usr/local/lib/node_modules/npm /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack /opt/yarn* /usr/local/bin/yarn /usr/local/bin/yarnpkg
COPY --from=build --chown=node:node /app/node_modules ./node_modules
COPY --from=build --chown=node:node /app/dist ./dist
COPY --chown=node:node package.json ./
COPY --chown=node:node --chmod=0755 docker/entrypoint.sh ./entrypoint.sh
# Usuario sin privilegios (uid 1000). Nada de llaves ni .env en la imagen: llegan en runtime.
USER node
EXPOSE 3000
ENTRYPOINT ["/sbin/tini", "--", "./entrypoint.sh"]
CMD ["api"]
