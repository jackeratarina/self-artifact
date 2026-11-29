# syntax=docker/dockerfile:1
FROM node:24.14.1-alpine

ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=8080 \
    DATA_DIR=/data

WORKDIR /app

# Zero runtime dependencies: the app is just the source tree.
COPY package.json ./
COPY bin ./bin
COPY src ./src
COPY skills ./skills

RUN mkdir -p /data && chown node:node /data
USER node

EXPOSE 8080
VOLUME ["/data"]

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD wget -qO- http://127.0.0.1:8080/healthz >/dev/null 2>&1 || exit 1

CMD ["node", "src/server/index.js"]
