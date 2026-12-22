# Build stage: has the compilers and headers canvas needs if no prebuilt binary fits.
FROM node:22-bookworm AS build

RUN apt-get update \
    && apt-get install -y --no-install-recommends \
        build-essential python3 pkg-config \
        libcairo2-dev libpango1.0-dev libjpeg-dev libgif-dev librsvg2-dev libpixman-1-dev \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev

# Runtime stage: only the shared libraries canvas links against, plus the
# Noto Serif CJK fonts the scoreboard image is drawn with.
FROM node:22-bookworm-slim

RUN apt-get update \
    && apt-get install -y --no-install-recommends \
        libcairo2 libpango-1.0-0 libpangocairo-1.0-0 libjpeg62-turbo libgif7 librsvg2-2 libpixman-1-0 \
        fontconfig fonts-noto-cjk fonts-noto-cjk-extra \
    && rm -rf /var/lib/apt/lists/*

ENV NODE_ENV=production
WORKDIR /app

COPY --from=build /app/node_modules ./node_modules
COPY . .

# The bot writes generated images and watcher diffs to ./tmp.
RUN mkdir -p tmp && chown -R node:node /app
USER node

# config.json is not baked in: mount it at /app/config.json.
CMD ["node", "index.js"]
