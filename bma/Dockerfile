# 빌드 컨텍스트: bma/ (docker build -f bma/Dockerfile bma/)
FROM node:22.23.4-bookworm-slim@sha256:5ec23b7c622b00547753bc6ffd78085dd868a68aeb41c8e0a1418f033e13d96d
WORKDIR /app
ENV NODE_ENV=production
COPY prebuilt/node-server.mjs /app/node-server.mjs
COPY prebuilt/THIRD_PARTY_NOTICES.txt /app/THIRD_PARTY_NOTICES.txt
USER node
EXPOSE 8000
CMD ["node", "node-server.mjs"]
