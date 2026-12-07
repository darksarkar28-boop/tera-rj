FROM node:24.22.3-bookworm-slim AS build

WORKDIR /app

COPY package.json pnpm-lock.yaml pnpm-workspace.yaml .npmrc ./
RUN corepack enable pnpm \
    && corepack install --global pnpm@11.25.0 \
    && pnpm install --frozen-lockfile

COPY . .
RUN pnpm build

FROM node:24.22.3-bookworm-slim

RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates curl ffmpeg python3 \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app
COPY --from=build --chown=node:node /app/.output ./.output
COPY --from=build --chown=node:node --chmod=0755 /app/bin/yt-dlp ./bin/yt-dlp

ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=3000 \
    PATH="/app/bin:${PATH}"

USER node
EXPOSE 3000
CMD ["node", ".output/server/index.mjs"]
