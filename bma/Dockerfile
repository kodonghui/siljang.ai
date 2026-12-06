# 빌드 컨텍스트: 저장소 루트 (docker build -f bma/Dockerfile .)
FROM node:22.23.4-bookworm-slim@sha256:5ec23b7c622b00547753bc6ffd78085dd868a68aeb41c8e0a1418f033e13d96d AS build
WORKDIR /src/bma
COPY bma/package.json bma/package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY bma/src/ src/
COPY app/server/src/calendar-input.ts app/server/src/time.ts app/server/src/encoding.ts app/server/src/kakao-consultation-guard.ts app/server/src/problem.ts /src/app/server/src/
RUN npm run build:node

FROM node:22.23.4-bookworm-slim@sha256:5ec23b7c622b00547753bc6ffd78085dd868a68aeb41c8e0a1418f033e13d96d
WORKDIR /app
ENV NODE_ENV=production
COPY --from=build --chown=node:node /src/bma/dist/node-server.mjs ./
USER node
EXPOSE 8000
CMD ["node", "node-server.mjs"]
