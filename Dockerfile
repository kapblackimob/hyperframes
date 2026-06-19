FROM node:22-bookworm-slim

RUN apt-get update && apt-get install -y --no-install-recommends \
    ca-certificates fonts-liberation fonts-noto-color-emoji fonts-noto-cjk \
    libasound2 libatk-bridge2.0-0 libatk1.0-0 libcairo2 libcups2 libdbus-1-3 \
    libdrm2 libgbm1 libglib2.0-0 libnspr4 libnss3 libpango-1.0-0 libpangocairo-1.0-0 \
    libx11-6 libxcb1 libxcomposite1 libxdamage1 libxext6 libxfixes3 libxkbcommon0 \
    libxrandr2 wget curl ffmpeg \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app

COPY package.json package-lock.json* ./
RUN npm install --omit=dev && npm cache clean --force

# ffmpeg do apt já vem em /usr/bin/ffmpeg E /usr/bin/ffprobe — sem precisar symlink
RUN /usr/bin/ffmpeg -version && /usr/bin/ffprobe -version

RUN npx hyperframes browser ensure

COPY server.mjs ./

ENV PORT=80
ENV NODE_ENV=production
EXPOSE 80

RUN npx hyperframes doctor || true

CMD ["node", "server.mjs"]