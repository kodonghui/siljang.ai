# 빌드 컨텍스트: 저장소 루트 (docker build -f bma.Dockerfile .)
FROM node:22.23.4-bookworm-slim@sha256:5ec23b7c622b00547753bc6ffd78085dd868a68aeb41c8e0a1418f033e13d96d
WORKDIR /app
ENV NODE_ENV=production
COPY bma/prebuilt/node-server.mjs /app/node-server.mjs
COPY bma/prebuilt/THIRD_PARTY_NOTICES.txt /app/THIRD_PARTY_NOTICES.txt
USER node
EXPOSE 8000
CMD ["node", "node-server.mjs"]
