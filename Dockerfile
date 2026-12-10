FROM node:20-bookworm-slim

# IronBrew3 needs a Lua 5.1 compiler and LuaJIT at obfuscation time.
RUN apt-get update \
    && apt-get install -y --no-install-recommends lua5.1 luajit ca-certificates curl \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app

COPY package.json ./
COPY . .

# Pre-fetch the matching IronBrew3 release binary when the build has network.
RUN node scripts/fetch-binary.js || echo "binary will be fetched at runtime"

ENV PORT=8080
ENV DATA_DIR=/data
VOLUME ["/data"]
EXPOSE 8080

CMD ["node", "start.js"]
