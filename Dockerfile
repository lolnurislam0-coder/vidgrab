FROM node:22-slim

RUN apt-get update && apt-get install -y --no-install-recommends \
    python3 \
    python3-pip \
    ffmpeg \
    ca-certificates \
  && pip3 install --no-cache-dir --break-system-packages yt-dlp \
  && npm install -g pnpm \
  && rm -rf /var/lib/apt/lists/*

WORKDIR /app
COPY package.json pnpm-lock.yaml ./
RUN pnpm install --frozen-lockfile --prod

COPY . .

ENV PORT=3456
ENV HOST=0.0.0.0
EXPOSE 3456

CMD ["node", "server.js"]
