# 빌드 컨텍스트: 저장소 루트 (docker build -f bma.Dockerfile .)
# Node 22.23.5 / Alpine 3.24.4 — 보안 업데이트 후 불필요한 패키지 관리자 제거
FROM node:22-alpine3.24@sha256:1314fb30ec37592d5845e5a160d522c0e680972aa534549940b8d73bde88481a
RUN apk upgrade --no-cache \
    && rm -rf /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/corepack \
      /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack \
      /opt/yarn-v* /usr/local/bin/yarn /usr/local/bin/yarnpkg
WORKDIR /app
ENV NODE_ENV=production
COPY bma/prebuilt/node-server.mjs /app/node-server.mjs
COPY bma/prebuilt/THIRD_PARTY_NOTICES.txt /app/THIRD_PARTY_NOTICES.txt
USER node
EXPOSE 8000
CMD ["node", "node-server.mjs"]
