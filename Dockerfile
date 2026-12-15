# Shareware server image: Node app + yt-dlp + ffmpeg (for site downloads
# and H.264 compatibility transcoding of downloaded videos).
FROM node:22-bookworm-slim

RUN apt-get update \
  && apt-get install -y --no-install-recommends ffmpeg ca-certificates curl unzip \
  && rm -rf /var/lib/apt/lists/*

# yt-dlp standalone binary (auto-updates itself on first runs when writable;
# here it just needs to execute — server also works with a system yt-dlp).
RUN curl -fsSL -o /usr/local/bin/yt-dlp https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp_linux \
  && chmod +x /usr/local/bin/yt-dlp \
  && yt-dlp --version

# Deno JS runtime — yt-dlp uses it to solve YouTube JS challenges, which
# datacenter-IP extraction depends on.
RUN curl -fsSL https://deno.land/install.sh | DENO_INSTALL=/usr/local sh \
  && deno --version

WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci

COPY . .

# Bake frontend config for the copy of the web app this server also serves.
# (When the suvhida.com frontend is used instead, it points its download
# calls at this server via PUBLIC_DOWNLOAD_API_URL at its own build time.)
ARG PUBLIC_SYNC_WS_URL=wss://shareware-sync.suvhida.com
ARG PUBLIC_DOWNLOAD_API_URL=
ENV PUBLIC_SYNC_WS_URL=$PUBLIC_SYNC_WS_URL \
    PUBLIC_DOWNLOAD_API_URL=$PUBLIC_DOWNLOAD_API_URL \
    NODE_ENV=production

RUN npm run build

EXPOSE 3001
CMD ["node", "server/index.mjs"]
